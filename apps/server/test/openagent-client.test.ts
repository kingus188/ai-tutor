import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createTlsServer } from "node:https";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { AppError } from "../src/http/errors";
import {
  OpenAgentClient,
  type OpenAgentPiece,
} from "../src/infra/llm/openagent-client";

const input = {
  llmProfileId: "model-one",
  agentId: "default",
  message: "full conversation",
  fileIds: [],
};
const done = 'event: done\ndata: {"done":true}\n\n';
const content = 'event: content\ndata: {"content":"answer"}\n\n';

type Handler = (
  request: IncomingMessage,
  response: ServerResponse,
  body: Buffer,
) => unknown;

async function fixture(
  t: TestContext,
  routes: Partial<
    Record<"login" | "profile" | "chat" | "cancel" | "upload", Handler>
  > = {},
) {
  const requests: { path: string; authorization?: string; body: Buffer }[] = [];
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const chunk of request) parts.push(chunk as Buffer);
    const body = Buffer.concat(parts);
    const path = request.url ?? "";
    requests.push({ path, authorization: request.headers.authorization, body });
    let route: keyof typeof routes | undefined;
    if (path === "/api/v1/auth/password/token") route = "login";
    else if (path.startsWith("/api/v1/admin/llm/")) route = "profile";
    else if (path === "/api/v1/agent/chat/stream") route = "chat";
    else if (path.endsWith("/cancel")) route = "cancel";
    else if (path === "/api/v1/agent/files") route = "upload";
    const handler = route && routes[route];
    if (handler) {
      await handler(request, response, body);
    } else if (route === "login") {
      response.end(
        JSON.stringify({ token_type: "Basic", access_token: "fixture-token" }),
      );
    } else if (route === "profile") {
      response.end(
        JSON.stringify({
          id: decodeURIComponent(path.slice("/api/v1/admin/llm/".length)),
          modality: "Text",
        }),
      );
    } else if (route === "chat") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(content + done);
    } else if (route === "cancel") {
      response.writeHead(204).end();
    } else if (route === "upload") {
      response.end(JSON.stringify({ fileId: "image-one" }));
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    const closed = once(server, "close");
    server.close();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseURL = `http://127.0.0.1:${address.port}`;
  const client = new OpenAgentClient({
    baseURL,
    username: "fixture-user",
    password: "fixture-password",
  });
  return { client, baseURL, requests };
}

async function collect(
  stream: AsyncIterable<OpenAgentPiece>,
): Promise<OpenAgentPiece[]> {
  const result: OpenAgentPiece[] = [];
  for await (const piece of stream) result.push(piece);
  return result;
}

function hasCode(code: string): (error: unknown) => boolean {
  return (error) =>
    error instanceof AppError && error.code === `OPENAGENT_${code}`;
}

function mockTimeouts(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // AbortSignal.timeout uses internal timers, so route it through the test clock.
  t.mock.method(AbortSignal, "timeout", (delay: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), delay);
    return controller.signal;
  });
}

test("OpenAgent scopes extended stream deadlines to each call on a shared client", async (t) => {
  const responses = new Map<string, ServerResponse>();
  const { client, requests } = await fixture(t, {
    chat: (_request, response, body) => {
      responses.set(JSON.parse(body.toString()).message, response);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(content);
    },
  });
  mockTimeouts(t);
  const worksheet = client.stream({ ...input, message: "worksheet" }, undefined, 600_000)[Symbol.asyncIterator]();
  const chat = client.stream({ ...input, message: "chat" })[Symbol.asyncIterator]();
  await Promise.all([worksheet.next(), chat.next()]);
  t.mock.timers.tick(179_999);
  responses.get("chat")!.write(content);
  assert.equal((await chat.next()).value?.text, "answer");
  const chatStopped = assert.rejects(chat.next(), hasCode("ABORTED"));
  t.mock.timers.tick(1);
  await chatStopped;
  t.mock.timers.tick(1);
  responses.get("worksheet")!.end(content + done);
  assert.equal((await worksheet.next()).value?.text, "answer");
  assert.equal((await worksheet.next()).done, true);
  const chats = requests.filter((request) => request.path.endsWith("/stream"));
  const chatId = JSON.parse(chats.find((request) => JSON.parse(request.body.toString()).message === "chat")!.body.toString()).context.conversationId;
  assert.deepEqual(requests.filter((request) => request.path.endsWith("/cancel")).map((request) => request.path), [
    `/api/v1/agent/conversations/${chatId}/cancel`,
  ]);
});

for (const stage of ["login", "upload"] as const) {
  test(`OpenAgent extended streams do not extend the ${stage} deadline`, async (t) => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    let streaming!: ServerResponse;
    const { client, requests } = await fixture(t, {
      [stage]: () => { started(); },
      chat: (_request, response) => {
        streaming = response;
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(content);
      },
    });
    mockTimeouts(t);
    const worksheet = client.stream(input, undefined, 600_000)[Symbol.asyncIterator]();
    if (stage === "upload") await worksheet.next();
    const stopped = assert.rejects(
      stage === "login" ? worksheet.next() : client.upload(new Uint8Array([1]), "image/png"),
      hasCode("ABORTED"),
    );
    await ready;
    t.mock.timers.tick(30_000);
    await stopped;
    if (stage === "upload") {
      streaming.end(done);
      assert.equal((await worksheet.next()).done, true);
    } else {
      assert.equal(requests.some((request) => request.path.endsWith("/stream")), false);
    }
    assert.equal(requests.some((request) => request.path.endsWith("/cancel")), false);
  });
}

test("OpenAgent shares one password login and preserves Basic authorization across concurrent callers", async (t) => {
  const { client, requests } = await fixture(t, {
    login: async (_request, response) => {
      await setImmediate();
      response.end(
        JSON.stringify({ token_type: "Basic", access_token: "fixture-token" }),
      );
    },
  });
  assert.deepEqual(
    await Promise.all([client.profile("one"), client.profile("two")]),
    [
      { id: "one", modality: "Text" },
      { id: "two", modality: "Text" },
    ],
  );
  await collect(client.stream(input));
  const login = requests.filter((request) => request.path.endsWith("/token"));
  assert.equal(login.length, 1);
  assert.equal(login[0]!.authorization, undefined);
  assert.deepEqual(JSON.parse(login[0]!.body.toString()), {
    username: "fixture-user",
    password: "fixture-password",
  });
  for (const request of requests.filter(
    (request) => !request.path.endsWith("/token"),
  )) {
    assert.equal(request.authorization, "Basic fixture-token");
    assert.ok(!request.body.includes("fixture-password"));
  }
});

test("OpenAgent credential rejection latches without another password attempt", async (t) => {
  const { client, requests } = await fixture(t, {
    login: (_request, response) =>
      response.writeHead(401).end("sensitive upstream authentication detail"),
  });
  await assert.rejects(client.profile("one"), hasCode("AUTHENTICATION_FAILED"));
  await assert.rejects(client.profile("two"), hasCode("AUTHENTICATION_FAILED"));
  assert.equal(requests.length, 1);
});

test("OpenAgent 401 on a side effect invalidates authentication without replay or password retry", async (t) => {
  const { client, requests } = await fixture(t, {
    upload: (_request, response) => response.writeHead(401).end(),
  });
  await assert.rejects(
    client.upload(new Uint8Array([1]), "image/png"),
    hasCode("AUTHENTICATION_FAILED"),
  );
  await assert.rejects(client.profile("one"), hasCode("AUTHENTICATION_FAILED"));
  assert.equal(
    requests.filter((request) => request.path.endsWith("/files")).length,
    1,
  );
  assert.equal(
    requests.filter((request) => request.path.endsWith("/token")).length,
    1,
  );
});

test("OpenAgent caller abort does not cancel a shared login needed by another caller", async (t) => {
  const abort = new AbortController();
  const { client, requests } = await fixture(t, {
    login: async (_request, response) => {
      abort.abort();
      await setImmediate();
      response.end(
        JSON.stringify({ token_type: "Basic", access_token: "fixture-token" }),
      );
    },
  });
  const first = assert.rejects(
    client.profile("one", abort.signal),
    hasCode("ABORTED"),
  );
  const second = client.profile("two");
  await first;
  assert.deepEqual(await second, { id: "two", modality: "Text" });
  assert.equal(
    requests.filter((request) => request.path.endsWith("/token")).length,
    1,
  );
});

test("OpenAgent decodes fragmented UTF-8, CRLF, comments, multiline data and execution status without emitting metadata", async (t) => {
  const { client, requests } = await fixture(t, {
    chat: async (_request, response) => {
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
      });
      const bytes = Buffer.from(
        '\ufeff: heartbeat\r\n\r\nevent: conversation\r\ndata: {}\r\n\r\nevent: execution_status\r\ndata: {"status":"queued","content":"not an answer"}\r\n\r\nevent: execution_status\r\ndata: {"status":"started"}\r\n\r\nevent: reasoning\r\ndata: {\r\ndata: "content":"推理🧠"}\r\n\r\nevent: content\r\ndata: {"content":"答案"}\r\n\r\nevent: done\r\ndata: {"done":true}\r\n\r\n',
      );
      for (const byte of bytes) {
        response.write(Buffer.from([byte]));
        await setImmediate();
      }
      response.end();
    },
  });
  assert.deepEqual(await collect(client.stream(input)), [
    { type: "reasoning", text: "推理🧠" },
    { type: "text", text: "答案" },
  ]);
  assert.equal(
    requests.filter((request) => request.path.endsWith("/cancel")).length,
    0,
  );
});

test("OpenAgent isolates every model call with a new UUID and sends the complete prompt", async (t) => {
  const { client, requests } = await fixture(t);
  await collect(client.stream(input));
  await collect(client.stream(input));
  const bodies = requests
    .filter((request) => request.path.endsWith("/stream"))
    .map((request) => JSON.parse(request.body.toString()));
  const ids = bodies.map((body) => body.context.conversationId);
  assert.match(
    ids[0],
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.notEqual(ids[0], ids[1]);
  for (const body of bodies) {
    assert.deepEqual(body, {
      message: input.message,
      fileIds: [],
      context: {
        llmProfileId: input.llmProfileId,
        agentId: input.agentId,
        conversationId: body.context.conversationId,
      },
    });
  }
});

for (const [name, wire, code] of [
  ["missing done", content, "INCOMPLETE_STREAM"],
  [
    "execution status without done",
    content + 'event: execution_status\ndata: {"status":"completed"}\n\n',
    "INCOMPLETE_STREAM",
  ],
  [
    "execution status error",
    'event: execution_status\ndata: {"status":"error"}\n\n',
    "STREAM_ERROR",
  ],
  [
    "unknown event",
    "event: unrecognized_event\ndata: {}\n\n",
    "INVALID_RESPONSE",
  ],
  [
    "incomplete done",
    content + 'event: done\ndata: {"done":true}',
    "INCOMPLETE_STREAM",
  ],
  [
    "false done",
    content + 'event: done\ndata: {"done":false}\n\n',
    "INVALID_RESPONSE",
  ],
  [
    "error done",
    content + 'event: done\ndata: {"done":true,"status":"error"}\n\n',
    "STREAM_ERROR",
  ],
  [
    "error event",
    "event: error\ndata: sensitive upstream prompt detail\n\n",
    "STREAM_ERROR",
  ],
  [
    "invalid JSON",
    "event: content\ndata: {broken json}\n\n",
    "INVALID_RESPONSE",
  ],
  [
    "remote tool call",
    'event: tool_call\ndata: {"toolArguments":"sensitive upstream prompt detail"}\n\n',
    "REMOTE_TOOL_REJECTED",
  ],
  [
    "remote tool result",
    "event: tool_result\ndata: {}\n\n",
    "REMOTE_TOOL_REJECTED",
  ],
] as const) {
  test(`OpenAgent rejects ${name} and explicitly cancels the owned conversation`, async (t) => {
    const { client, requests } = await fixture(t, {
      chat: (_request, response) => {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.end(wire);
      },
    });
    await assert.rejects(collect(client.stream(input)), (error: unknown) => {
      assert.ok(hasCode(code)(error));
      assert.ok(!String(error).includes("sensitive upstream"));
      return true;
    });
    const sent = requests.find((request) => request.path.endsWith("/stream"))!;
    const id = JSON.parse(sent.body.toString()).context.conversationId;
    assert.equal(
      requests.filter(
        (request) =>
          request.path === `/api/v1/agent/conversations/${id}/cancel`,
      ).length,
      1,
    );
  });
}

for (const action of ["abort", "return"] as const) {
  test(`OpenAgent ${action} explicitly cancels before closing the streaming connection`, async (t) => {
    const abort = new AbortController();
    let streaming: ServerResponse;
    let openAtCancellation = false;
    const { client, requests } = await fixture(t, {
      chat: (_request, response) => {
        streaming = response;
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(content);
      },
      cancel: (_request, response) => {
        openAtCancellation = !streaming.destroyed;
        response.writeHead(204).end();
      },
    });
    const iterator = client.stream(input, abort.signal, 600_000)[Symbol.asyncIterator]();
    assert.deepEqual(await iterator.next(), {
      done: false,
      value: { type: "text", text: "answer" },
    });
    if (action === "abort") {
      const next = iterator.next();
      abort.abort();
      await assert.rejects(next, hasCode("ABORTED"));
    } else {
      assert.equal((await iterator.return!()).done, true);
    }
    assert.equal(openAtCancellation, true);
    assert.equal(
      requests.filter((request) => request.path.endsWith("/cancel")).length,
      1,
    );
  });
}

test("OpenAgent iterator return unblocks a pending read and cancels only once", async (t) => {
  const { client, requests } = await fixture(t, {
    chat: (_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(content);
    },
  });
  const iterator = client.stream(input)[Symbol.asyncIterator]();
  await iterator.next();
  const next = assert.rejects(iterator.next(), hasCode("ABORTED"));
  const returned = iterator.return!();
  await next;
  assert.equal((await returned).done, true);
  assert.equal(
    requests.filter((request) => request.path.endsWith("/cancel")).length,
    1,
  );
});

test("OpenAgent surfaces cancellation failure instead of reporting a successful iterator return", async (t) => {
  const { client } = await fixture(t, {
    chat: (_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(content);
    },
    cancel: (_request, response) =>
      response.writeHead(503).end("sensitive upstream prompt detail"),
  });
  const iterator = client.stream(input)[Symbol.asyncIterator]();
  await iterator.next();
  await assert.rejects(iterator.return!(), hasCode("CANCELLATION_FAILED"));
});

test("OpenAgent refuses redirects on password and authenticated requests without contacting their targets", async (t) => {
  let targetRequests = 0;
  const target = await fixture(t, {
    login: (_request, response) => {
      targetRequests++;
      response.end();
    },
    profile: (_request, response) => {
      targetRequests++;
      response.end();
    },
  });
  const login = await fixture(t, {
    login: (_request, response) =>
      response
        .writeHead(307, {
          Location: `${target.baseURL}/api/v1/auth/password/token`,
        })
        .end(),
  });
  const authenticated = await fixture(t, {
    profile: (_request, response) =>
      response
        .writeHead(302, { Location: `${target.baseURL}/api/v1/admin/llm/one` })
        .end(),
  });
  await assert.rejects(
    login.client.profile("one"),
    hasCode("REDIRECT_REJECTED"),
  );
  await assert.rejects(
    authenticated.client.profile("one"),
    hasCode("REDIRECT_REJECTED"),
  );
  assert.equal(targetRequests, 0);
});

test("OpenAgent multipart upload uses one file field and preserves binary bytes", async (t) => {
  let uploadType = "";
  const { client, requests } = await fixture(t, {
    upload: (request, response) => {
      uploadType = request.headers["content-type"] ?? "";
      response.end(JSON.stringify({ fileId: "image-one" }));
    },
  });
  const bytes = new Uint8Array([0, 255, 128, 13, 10]);
  assert.equal(await client.upload(bytes, "image/png"), "image-one");
  const boundary = uploadType.split("boundary=")[1];
  assert.ok(boundary);
  const sent = requests.find((request) =>
    request.path.endsWith("/files"),
  )!.body;
  assert.deepEqual(
    sent,
    Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="image"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  );
});

test("OpenAgent rejects oversized input before login and bounds JSON responses and SSE events", async (t) => {
  const unused = await fixture(t);
  await assert.rejects(
    unused.client.upload(new Uint8Array(4 * 1024 * 1024 + 1), "image/png"),
    hasCode("INVALID_IMAGE"),
  );
  await assert.rejects(
    unused.client.upload(new Uint8Array([1]), "text/plain"),
    hasCode("INVALID_IMAGE"),
  );
  await assert.rejects(
    collect(
      unused.client.stream({ ...input, message: "\u0000".repeat(200_000) }),
    ),
    hasCode("INVALID_REQUEST"),
  );
  await assert.rejects(
    collect(
      unused.client.stream({ ...input, fileIds: ["1", "2", "3", "4", "5"] }),
    ),
    hasCode("INVALID_REQUEST"),
  );
  assert.equal(unused.requests.length, 0);
  const oversized = await fixture(t, {
    profile: (_request, response) => response.end(" ".repeat(1024 * 1024 + 1)),
    chat: (_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(`event: content\ndata: ${"x".repeat(256 * 1024 + 1)}`);
    },
  });
  await assert.rejects(
    oversized.client.profile("one"),
    hasCode("RESPONSE_TOO_LARGE"),
  );
  await assert.rejects(
    collect(oversized.client.stream(input)),
    hasCode("EVENT_TOO_LARGE"),
  );
});

test("OpenAgent validates direct-constructor origins and pin configuration", () => {
  const options = { username: "fixture-user", password: "fixture-password" };
  for (const baseURL of [
    "http://example.com",
    "https://user:password@example.com",
    "https://example.com/api/v1",
    "https://example.com?query=1",
    "https://example.com#fragment",
    "file:///tmp/openagent",
  ]) {
    assert.throws(
      () => new OpenAgentClient({ ...options, baseURL }),
      (error) =>
        error instanceof AppError && error.code === "OPENAGENT_CONFIGURATION",
    );
  }
  assert.throws(
    () =>
      new OpenAgentClient({
        ...options,
        baseURL: "https://localhost",
        certificateSha256: "wrong",
      }),
    AppError,
  );
  assert.throws(
    () =>
      new OpenAgentClient({
        ...options,
        baseURL: "http://localhost",
        certificateSha256: "00".repeat(32),
      }),
    AppError,
  );
});

test("OpenAgent validates the exact TLS socket before transmitting any credential bytes", async (t) => {
  const [key, cert] = await Promise.all([
    readFile(new URL("./fixtures/openagent/key.pem", import.meta.url)),
    readFile(new URL("./fixtures/openagent/cert.pem", import.meta.url)),
  ]);
  let applicationBytes = 0;
  let requestCount = 0;
  const server = createTlsServer({ key, cert }, (request, response) => {
    requestCount++;
    if (request.url?.endsWith("/token")) {
      response.end(
        JSON.stringify({ token_type: "Basic", access_token: "fixture-token" }),
      );
    } else {
      response.end(JSON.stringify({ id: "one", modality: "Text" }));
    }
  });
  server.on("secureConnection", (socket) =>
    socket.on("data", (bytes: Buffer) => {
      applicationBytes += bytes.byteLength;
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    const closed = once(server, "close");
    server.close();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const options = {
    baseURL: `https://127.0.0.1:${address.port}`,
    username: "fixture-user",
    password: "fixture-password",
  };
  const mismatch = new OpenAgentClient({
    ...options,
    certificateSha256: "00".repeat(32),
  });
  await assert.rejects(
    mismatch.profile("one"),
    hasCode("CERTIFICATE_MISMATCH"),
  );
  assert.equal(applicationBytes, 0);
  assert.equal(requestCount, 0);
  await assert.rejects(
    new OpenAgentClient(options).profile("one"),
    hasCode("NETWORK_ERROR"),
  );
  assert.equal(applicationBytes, 0);
  assert.equal(requestCount, 0);
  const certificateSha256 = createHash("sha256")
    .update(new X509Certificate(cert).raw)
    .digest("hex");
  assert.deepEqual(
    await new OpenAgentClient({ ...options, certificateSha256 }).profile("one"),
    { id: "one", modality: "Text" },
  );
  assert.equal(requestCount, 2);
  assert.ok(applicationBytes > 0);
});

test("OpenAgent cancellation failure reaches iterator return even with a pending read", async (t) => {
  const { client } = await fixture(t, {
    chat: (_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(content);
    },
    cancel: (_request, response) => response.writeHead(503).end(),
  });
  const iterator = client.stream(input)[Symbol.asyncIterator]();
  await iterator.next();
  const next = assert.rejects(iterator.next(), hasCode("CANCELLATION_FAILED"));
  const returned = assert.rejects(
    iterator.return!(),
    hasCode("CANCELLATION_FAILED"),
  );
  await Promise.all([next, returned]);
});

test(
  "OpenAgent cancels a stalled request within the separate cancellation deadline",
  { timeout: 6_000 },
  async (t) => {
    let cancelStarted!: () => void;
    const cancelling = new Promise<void>((resolve) => { cancelStarted = resolve; });
    const { client, requests } = await fixture(t, {
      chat: (_request, response) => {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(content);
      },
      cancel: () => { cancelStarted(); },
    });
    mockTimeouts(t);
    const iterator = client.stream(input, undefined, 600_000)[Symbol.asyncIterator]();
    await iterator.next();
    const stopped = assert.rejects(iterator.return!(), hasCode("CANCELLATION_FAILED"));
    await cancelling;
    t.mock.timers.tick(3_000);
    await stopped;
    assert.equal(
      requests.filter((request) => request.path.endsWith("/cancel")).length,
      1,
    );
  },
);

for (const event of ["conversation", "done"] as const) {
  test(`OpenAgent rejects a mismatched ${event} identity without exposing pieces or cancelling another conversation`, async (t) => {
    const otherId = "unrelated-conversation";
    const { client, requests } = await fixture(t, {
      chat: (_request, response) => {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.end(
          `event: ${event}\ndata: ${JSON.stringify({ conversationId: otherId, done: true })}\n\n${content}${done}`,
        );
      },
    });
    const pieces: OpenAgentPiece[] = [];
    await assert.rejects(
      (async () => {
        for await (const piece of client.stream(input)) pieces.push(piece);
      })(),
      hasCode("CONVERSATION_MISMATCH"),
    );
    assert.deepEqual(pieces, []);
    const sent = requests.find((request) => request.path.endsWith("/stream"))!;
    const expectedId = JSON.parse(sent.body.toString()).context.conversationId;
    assert.notEqual(expectedId, otherId);
    assert.deepEqual(
      requests
        .filter((request) => request.path.endsWith("/cancel"))
        .map((request) => request.path),
      [`/api/v1/agent/conversations/${expectedId}/cancel`],
    );
  });
}
