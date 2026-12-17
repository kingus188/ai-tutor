import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { test, type TestContext } from "node:test";
import {
  generateText,
  stepCountIs,
  streamText,
  tool,
  type ModelMessage,
} from "ai";
import { z } from "zod";
import { OpenAgentClient } from "../src/infra/llm/openagent-client";
import { createOpenAgentModel } from "../src/infra/llm/openagent-model";

type ChatRequest = {
  message: string;
  fileIds: string[];
  context: { conversationId: string; llmProfileId: string; agentId: string };
};
type Reply = (response: ServerResponse, request: ChatRequest) => void;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0X8AAAAASUVORK5CYII=",
  "base64",
);
const answer = "RUOYU_ANSWER\n";
const plan = (name = "add", args: unknown = { value: 2 }) =>
  `RUOYU_TOOLS\n${JSON.stringify({ calls: [{ name, arguments: args }] })}`;

function event(response: ServerResponse, type: string, data: unknown) {
  response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
}

function complete(text: string): Reply {
  return (response) => {
    event(response, "content", { content: text });
    event(response, "done", { done: true });
    response.end();
  };
}

async function fixture(
  t: TestContext,
  replies: Reply[],
  modality: "Text" | "Multimodal" = "Text",
  cancelStatus = 200,
) {
  const chats: ChatRequest[] = [];
  const uploads: { body: Buffer; contentType: string }[] = [];
  const cancellations: string[] = [];
  const notifications = new EventEmitter();
  const cancelled = once(notifications, "cancel");
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const json = (value: unknown) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(value));
    };
    if (request.url === "/api/v1/auth/password/token")
      return json({ token_type: "Basic", access_token: "fixture-token" });
    if (request.url === "/api/v1/admin/llm/existing-model")
      return json({ id: "existing-model", modality });
    if (request.url === "/api/v1/agent/files") {
      uploads.push({
        body,
        contentType: request.headers["content-type"] ?? "",
      });
      return json({ fileId: `uploaded-${uploads.length}` });
    }
    if (request.url?.endsWith("/cancel")) {
      cancellations.push(request.url);
      notifications.emit("cancel");
      response.statusCode = cancelStatus;
      return json({ cancelled: true });
    }
    if (request.url === "/api/v1/agent/chat/stream") {
      const chat = JSON.parse(body.toString()) as ChatRequest;
      chats.push(chat);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const reply = replies[chats.length - 1];
      assert.ok(reply, "unexpected extra model call");
      reply(response, chat);
      return;
    }
    response.writeHead(404).end();
  }
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : undefined);
    });
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(async () => {
    const closing = once(server, "close");
    server.closeAllConnections();
    server.close();
    await closing;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new OpenAgentClient({
    baseURL: `http://127.0.0.1:${address.port}`,
    username: "fixture-user",
    password: "fixture-password",
  });
  const model = createOpenAgentModel({ client, model: "existing-model" });
  return { client, model, chats, uploads, cancellations, cancelled };
}

function payload(chat: ChatRequest) {
  const marker = "\nRUOYU_REQUEST\n";
  const offset = chat.message.indexOf(marker);
  assert.notEqual(offset, -1);
  return JSON.parse(chat.message.slice(offset + marker.length)) as {
    messages: { role: string; content: string | Record<string, unknown>[] }[];
    tools: { name: string; inputSchema: unknown }[];
    toolChoice: { type: string; toolName?: string };
    responseFormat: { type: string };
  };
}

test("OpenAgent streams framed answers and reasoning separately without invented token usage", async (t) => {
  const f = await fixture(t, [
    (response) => {
      event(response, "reasoning", { content: "private reasoning" });
      for (const content of ["RUO", "YU_ANS", "WER\n", "Hello", " world"])
        event(response, "content", { content });
      event(response, "done", { done: true, usage: { contextTokens: 900 } });
      response.end();
    },
    complete(answer + "generated"),
  ]);
  const result = streamText({
    model: f.model,
    prompt: "question",
    maxRetries: 0,
  });
  const deltas: string[] = [];
  for await (const chunk of result.fullStream)
    if (chunk.type === "text-delta") deltas.push(chunk.text);
  assert.deepEqual(deltas, ["Hello", " world"]);
  assert.equal(await result.text, "Hello world");
  assert.equal(await result.reasoningText, "private reasoning");
  assert.equal((await result.usage).inputTokens, undefined);
  assert.equal((await result.usage).outputTokens, undefined);
  const generated = await generateText({
    model: f.model,
    prompt: "other question",
    maxRetries: 0,
  });
  assert.equal(generated.text, "generated");
  assert.equal(generated.request.body, undefined);
  assert.equal(generated.response.body, undefined);
});

for (const stop of ["deadline", "caller"] as const) {
  test(`OpenAgent model-scoped worksheet timeout honors ${stop} cancellation`, async (t) => {
    let response!: ServerResponse;
    const f = await fixture(t, [(stream) => {
      response = stream;
      event(stream, "content", { content: answer + "partial" });
    }]);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(AbortSignal, "timeout", (delay: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), delay);
      return controller.signal;
    });
    const model = createOpenAgentModel({ client: f.client, model: "existing-model", responseTimeoutMs: 240_000 });
    const caller = new AbortController();
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "worksheet" }] }],
      abortSignal: caller.signal,
    });
    const reader = stream.getReader();
    try {
      while (true) {
        const part = await reader.read();
        assert.equal(part.done, false);
        if (part.value?.type === "text-delta") break;
      }
      t.mock.timers.tick(stop === "deadline" ? 239_999 : 180_001);
      event(response, "content", { content: " still running" });
      assert.deepEqual((await reader.read()).value, { type: "text-delta", id: "answer", delta: " still running" });
      const reason = new Error("caller stopped worksheet");
      const stopped = assert.rejects(reader.read(), stop === "deadline"
        ? { code: "OPENAGENT_ABORTED" }
        : (error: unknown) => error === reason);
      if (stop === "deadline") t.mock.timers.tick(1);
      else caller.abort(reason);
      await stopped;
      await f.cancelled;
      assert.deepEqual(f.cancellations, [`/api/v1/agent/conversations/${f.chats[0]!.context.conversationId}/cancel`]);
    } finally {
      reader.releaseLock();
    }
  });
}

for (const streaming of [false, true]) {
  test(`OpenAgent ${streaming ? "streamText" : "generateText"} executes tools only locally and replays authoritative history`, async (t) => {
    let effects = 0;
    const localCapability = "owner-only-capability";
    const f = await fixture(t, [
      (response) => {
        event(response, "reasoning", {
          content: "do not replay this reasoning",
        });
        event(response, "content", { content: plan() });
        assert.equal(effects, 0);
        event(response, "done", { done: true });
        response.end();
      },
      complete(answer + "The sum is 3"),
    ]);
    const options = {
      model: f.model,
      prompt: "add one",
      maxRetries: 0,
      stopWhen: stepCountIs(2),
      tools: {
        add: tool({
          inputSchema: z.object({ value: z.number() }),
          execute: ({ value }) => {
            assert.equal(localCapability, "owner-only-capability");
            effects++;
            return { sum: value + 1 };
          },
        }),
      },
    };
    const result = streaming
      ? streamText(options)
      : await generateText(options);
    assert.equal(await result.text, "The sum is 3");
    assert.equal(effects, 1);
    assert.equal(f.chats.length, 2);
    assert.notEqual(
      f.chats[0]!.context.conversationId,
      f.chats[1]!.context.conversationId,
    );
    const second = payload(f.chats[1]!);
    assert.equal(second.messages[0]!.role, "user");
    const assistant = second.messages.find(
      (message) => message.role === "assistant",
    )!.content as Record<string, unknown>[];
    const called = assistant.find((part) => part.type === "tool-call")!;
    const returned = (
      second.messages.find((message) => message.role === "tool")!
        .content as Record<string, unknown>[]
    )[0]!;
    assert.match(String(called.toolCallId), /^[0-9a-f-]{36}$/);
    assert.equal(called.toolCallId, returned.toolCallId);
    assert.deepEqual(called.arguments, { value: 2 });
    assert.deepEqual(returned.output, { type: "json", value: { sum: 3 } });
    assert.equal(
      f.chats[1]!.message.includes("do not replay this reasoning"),
      false,
    );
    assert.equal(f.chats[1]!.message.includes(localCapability), false);
    assert.equal(second.tools[0]!.name, "add");
  });
}

test("OpenAgent leaves argument schema validation to AI SDK and invalid input never executes", async (t) => {
  const f = await fixture(t, [
    complete(plan("add", { value: "not a number" })),
  ]);
  let effects = 0;
  const result = await generateText({
    model: f.model,
    prompt: "x",
    maxRetries: 0,
    tools: {
      add: tool({
        inputSchema: z.object({ value: z.number() }),
        execute: () => {
          effects++;
          return 1;
        },
      }),
    },
  });
  assert.equal(effects, 0);
  assert.equal(result.toolCalls[0]!.invalid, true);
});

for (const [choice, output, success] of [
  ["none", answer + "no tool", true],
  ["none", plan(), false],
  ["required", plan(), true],
  ["required", answer + "must not answer", false],
  [{ type: "tool", toolName: "add" }, plan(), true],
  [{ type: "tool", toolName: "add" }, plan("other"), false],
] as const) {
  test(`OpenAgent enforces tool choice ${JSON.stringify(choice)} with ${success ? "valid" : "invalid"} frame`, async (t) => {
    const f = await fixture(t, [complete(output)]);
    let effects = 0;
    const addition = tool({
      inputSchema: z.object({ value: z.number() }),
      execute: () => {
        effects++;
        return 1;
      },
    });
    const pending = generateText({
      model: f.model,
      prompt: "x",
      maxRetries: 0,
      toolChoice: choice,
      tools: { add: addition, other: addition },
    });
    if (success) {
      await pending;
      assert.equal(effects, choice === "none" ? 0 : 1);
    } else {
      await assert.rejects(pending, { code: "OPENAGENT_PROTOCOL_ERROR" });
      assert.equal(effects, 0);
    }
  });
}

for (const output of [
  "Here is the answer: RUOYU_ANSWER\nanswer",
  "```\nRUOYU_ANSWER\nanswer\n```",
  "RUOYU_UNKNOWN\nanswer",
  "RUOYU_ANSWER",
  "RUOYU_ANSWER\n",
  "RUOYU_ANSWER\n \n",
  "",
  "RUOYU_TOOLS\n{broken json",
  'RUOYU_TOOLS\n{"calls":[]}',
  plan("unknown"),
  plan("add", []),
  `RUOYU_TOOLS\n${JSON.stringify({
    calls: [
      { name: "add", arguments: { value: 1 } },
      { name: "unknown", arguments: {} },
    ],
  })}`,
  `RUOYU_TOOLS\n${JSON.stringify({ calls: [{ name: "add", arguments: { value: 1 }, toolCallId: "injected-id" }] })}`,
]) {
  test(`OpenAgent rejects malformed output without local effects: ${output.slice(0, 48)}`, async (t) => {
    const f = await fixture(t, [complete(output)]);
    let effects = 0;
    await assert.rejects(
      generateText({
        model: f.model,
        prompt: "x",
        maxRetries: 0,
        tools: {
          add: tool({
            inputSchema: z.object({ value: z.number() }),
            execute: () => {
              effects++;
              return 1;
            },
          }),
        },
      }),
      { code: "OPENAGENT_PROTOCOL_ERROR" },
    );
    assert.equal(effects, 0);
  });
}

for (const failure of ["truncated", "error", "remote-tool"] as const) {
  test(`OpenAgent withholds complete tool plans when upstream is ${failure}`, async (t) => {
    const f = await fixture(t, [
      (response) => {
        event(response, "content", { content: plan() });
        if (failure === "error")
          event(response, "error", { error: "upstream secret details" });
        if (failure === "remote-tool")
          event(response, "tool_call", {
            name: "add",
            arguments: { value: 2 },
          });
        response.end();
      },
    ]);
    let effects = 0;
    await assert.rejects(
      generateText({
        model: f.model,
        prompt: "x",
        maxRetries: 0,
        tools: {
          add: tool({
            inputSchema: z.object({ value: z.number() }),
            execute: () => {
              effects++;
              return 1;
            },
          }),
        },
      }),
      (error: unknown) =>
        error instanceof Error &&
        !error.message.includes("upstream secret details"),
    );
    assert.equal(effects, 0);
  });
}

const imageMessage: ModelMessage = {
  role: "user",
  content: [
    { type: "text", text: "inspect attached" },
    { type: "file", mediaType: "image/png", data: { type: "data", data: png } },
  ],
};
const fileHistory: ModelMessage[] = [
  {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "local-call",
        toolName: "loadImage",
        input: {},
      },
    ],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "local-call",
        toolName: "loadImage",
        output: {
          type: "content",
          value: [
            { type: "text", text: "tool image" },
            {
              type: "file",
              mediaType: "image/png",
              data: { type: "data", data: png },
            },
          ],
        },
      },
    ],
  },
];

for (const messages of [
  [imageMessage],
  [{ role: "user", content: "read file" } as ModelMessage, ...fileHistory],
]) {
  test("OpenAgent Text profiles explicitly reject prompt and tool-result images before upload or chat", async (t) => {
    const f = await fixture(t, []);
    await assert.rejects(
      generateText({ model: f.model, messages, maxRetries: 0 }),
      { status: 422, code: "OPENAGENT_IMAGE_UNSUPPORTED" },
    );
    assert.equal(f.uploads.length, 0);
    assert.equal(f.chats.length, 0);
  });
}

test("OpenAgent Multimodal uploads inline images and retains role and tool-result association", async (t) => {
  const f = await fixture(
    t,
    [complete(answer + "Both images read")],
    "Multimodal",
  );
  const result = await generateText({
    model: f.model,
    messages: [imageMessage, ...fileHistory],
    maxRetries: 0,
  });
  assert.equal(result.text, "Both images read");
  assert.equal(f.uploads.length, 2);
  for (const upload of f.uploads) {
    assert.match(upload.contentType, /^multipart\/form-data; boundary=/);
    assert.match(upload.body.toString(), /name="file"/);
    assert.ok(upload.body.includes(png));
  }
  const chat = f.chats[0]!;
  assert.deepEqual(chat.fileIds, ["uploaded-1", "uploaded-2"]);
  const messages = payload(chat).messages;
  assert.deepEqual((messages[0]!.content as Record<string, unknown>[])[1], {
    type: "file",
    mediaType: "image/png",
    fileId: "uploaded-1",
  });
  const toolResult = (messages[2]!.content as Record<string, unknown>[])[0]!;
  assert.equal(toolResult.toolCallId, "local-call");
  assert.deepEqual(toolResult.output, {
    type: "content",
    value: [
      { type: "text", text: "tool image" },
      { type: "file", mediaType: "image/png", fileId: "uploaded-2" },
    ],
  });
  assert.equal(chat.message.includes(png.toString("base64")), false);
});

test("OpenAgent checks every image before uploading, enforcing count and byte limits", async (t) => {
  const f = await fixture(t, [], "Multimodal");
  const file = {
    type: "file",
    mediaType: "image/png",
    data: { type: "data", data: png },
  } as const;
  for (const content of [
    Array.from({ length: 5 }, () => file),
    [
      file,
      {
        ...file,
        data: {
          type: "data" as const,
          data: new Uint8Array(4 * 1024 * 1024 + 1),
        },
      },
    ],
  ]) {
    await assert.rejects(
      generateText({
        model: f.model,
        messages: [{ role: "user", content }],
        maxRetries: 0,
      }),
      { status: 422, code: "OPENAGENT_IMAGE_LIMIT" },
    );
  }
  assert.equal(f.uploads.length, 0);
  assert.equal(f.chats.length, 0);
});

test("OpenAgent refuses external URLs and unsupported parts rather than fetching or omitting them", async (t) => {
  const f = await fixture(t, [], "Multimodal");
  const prompts: ModelMessage[][] = [
    [
      {
        role: "user",
        content: [
          {
            type: "file",
            mediaType: "image/png",
            data: {
              type: "url",
              url: new URL("https://must-not-fetch.invalid/image.png"),
            },
          },
        ],
      },
    ],
    [
      {
        role: "user",
        content: [
          {
            type: "file",
            mediaType: "application/pdf",
            data: { type: "data", data: Buffer.from("%PDF-1.7") },
          },
        ],
      },
    ],
    [
      {
        role: "assistant",
        content: [
          {
            type: "custom",
            kind: "other.hidden",
            providerOptions: { other: { value: "do not forward" } },
          },
        ],
      },
    ],
  ];
  for (const messages of prompts) {
    await assert.rejects(
      generateText({ model: f.model, messages, maxRetries: 0 }),
      { status: 422, code: "OPENAGENT_UNSUPPORTED_INPUT" },
    );
  }
  assert.equal(f.uploads.length, 0);
  assert.equal(f.chats.length, 0);
});

test("OpenAgent reports unsupported generation controls and never forwards secrets or returns request telemetry", async (t) => {
  const f = await fixture(t, [complete(answer + '{"ok":true}')]);
  const result = await f.model.doGenerate({
    prompt: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "JSON please",
            providerOptions: { private: { value: "part-secret" } },
          },
        ],
        providerOptions: { private: { value: "message-secret" } },
      },
    ],
    maxOutputTokens: 1,
    temperature: 0,
    topP: 0.5,
    topK: 2,
    presencePenalty: 0,
    frequencyPenalty: 0,
    seed: 1,
    stopSequences: ["ok"],
    reasoning: "high",
    includeRawChunks: true,
    responseFormat: { type: "json", schema: { type: "object" } },
    headers: { Authorization: "header-secret" },
    providerOptions: { private: { value: "option-secret" } },
    tools: [
      {
        type: "function",
        name: "unused",
        inputSchema: { type: "object" },
        strict: true,
        providerOptions: { private: { value: "tool-secret" } },
      },
    ],
  });
  assert.equal(
    result.content.find((part) => part.type === "text")?.text,
    '{"ok":true}',
  );
  const features = result.warnings
    .filter((warning) => warning.type === "unsupported")
    .map((warning) => warning.feature);
  for (const feature of [
    "maxOutputTokens",
    "temperature",
    "topP",
    "topK",
    "presencePenalty",
    "frequencyPenalty",
    "seed",
    "stopSequences",
    "reasoning",
    "responseFormat",
    "headers",
    "providerOptions",
    "includeRawChunks",
    "tool.strict",
  ])
    assert.ok(features.includes(feature), feature);
  for (const secret of [
    "part-secret",
    "message-secret",
    "header-secret",
    "option-secret",
    "tool-secret",
    "fixture-password",
  ])
    assert.equal(f.chats[0]!.message.includes(secret), false);
  assert.equal(payload(f.chats[0]!).responseFormat.type, "json");
  assert.equal(result.request, undefined);
  assert.equal(result.response, undefined);
});

test("OpenAgent rejects provider tools before any remote execution", async (t) => {
  const f = await fixture(t, []);
  await assert.rejects(
    async () =>
      f.model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
        tools: [
          { type: "provider", id: "provider.remote", name: "remote", args: {} },
        ],
      }),
    { code: "OPENAGENT_UNSUPPORTED_INPUT" },
  );
  assert.equal(f.chats.length, 0);
});

test("OpenAgent independent calls never share request history or remote conversations", async (t) => {
  const f = await fixture(t, [
    complete(answer + "first"),
    complete(answer + "second"),
  ]);
  await generateText({
    model: f.model,
    prompt: "owner-A-history",
    maxRetries: 0,
  });
  await generateText({
    model: f.model,
    prompt: "owner-B-history",
    maxRetries: 0,
  });
  assert.notEqual(
    f.chats[0]!.context.conversationId,
    f.chats[1]!.context.conversationId,
  );
  assert.equal(f.chats[1]!.message.includes("owner-A-history"), false);
  assert.deepEqual(payload(f.chats[1]!).messages, [
    { role: "user", content: [{ type: "text", text: "owner-B-history" }] },
  ]);
});

test(
  "OpenAgent SDK abort cancels the detached remote run",
  { timeout: 3000 },
  async (t) => {
    const f = await fixture(t, [
      (response) => {
        event(response, "content", { content: answer + "partial" });
      },
    ]);
    const cancellation = new AbortController();
    const result = streamText({
      model: f.model,
      prompt: "x",
      maxRetries: 0,
      abortSignal: cancellation.signal,
      onError: () => {},
    });
    for await (const chunk of result.fullStream) {
      if (chunk.type === "text-delta") {
        cancellation.abort();
        break;
      }
    }
    await f.cancelled;
    assert.equal(f.cancellations.length, 1);
    assert.ok(f.cancellations[0]!.includes(f.chats[0]!.context.conversationId));
  },
);

test(
  "OpenAgent returning a provider stream early cleans up the remote iterator",
  { timeout: 3000 },
  async (t) => {
    const f = await fixture(t, [
      (response) => {
        event(response, "content", { content: answer + "partial" });
      },
    ]);
    const { stream } = await f.model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
    });
    const reader = stream.getReader();
    while (true) {
      const next = await reader.read();
      assert.equal(next.done, false);
      if (next.value?.type === "text-delta") break;
    }
    await reader.cancel();
    reader.releaseLock();
    await f.cancelled;
    assert.equal(f.cancellations.length, 1);
  },
);

test("OpenAgent tool-produced images flow through the next local SDK step", async (t) => {
  const f = await fixture(
    t,
    [complete(plan("loadImage", {})), complete(answer + "Read the tool image")],
    "Multimodal",
  );
  let effects = 0;
  const result = await generateText({
    model: f.model,
    prompt: "load and inspect image",
    maxRetries: 0,
    stopWhen: stepCountIs(2),
    tools: {
      loadImage: tool({
        inputSchema: z.object({}),
        execute: () => {
          effects++;
          return png;
        },
        toModelOutput: ({ output }) => ({
          type: "content",
          value: [
            {
              type: "file",
              mediaType: "image/png",
              data: { type: "data", data: output },
            },
          ],
        }),
      }),
    },
  });
  assert.equal(result.text, "Read the tool image");
  assert.equal(effects, 1);
  assert.deepEqual(f.chats[0]!.fileIds, []);
  assert.deepEqual(f.chats[1]!.fileIds, ["uploaded-1"]);
  const history = payload(f.chats[1]!).messages;
  const returned = (
    history.find((message) => message.role === "tool")!.content as Record<
      string,
      unknown
    >[]
  )[0]!;
  assert.deepEqual(returned.output, {
    type: "content",
    value: [{ type: "file", mediaType: "image/png", fileId: "uploaded-1" }],
  });
});

for (const oversized of ["bytes", "calls"] as const) {
  test(`OpenAgent rejects excessive tool plan ${oversized} without executing any call`, async (t) => {
    const body =
      oversized === "bytes"
        ? JSON.stringify({
            calls: [
              {
                name: "add",
                arguments: { value: 1, note: "界".repeat(24 * 1024) },
              },
            ],
          })
        : JSON.stringify({
            calls: Array.from({ length: 33 }, () => ({
              name: "add",
              arguments: { value: 1 },
            })),
          });
    const f = await fixture(t, [
      (response) => {
        event(response, "content", { content: "RUOYU_TOOLS\n" });
        for (let offset = 0; offset < body.length; offset += 1024)
          event(response, "content", {
            content: body.slice(offset, offset + 1024),
          });
        event(response, "done", { done: true });
        response.end();
      },
    ]);
    let effects = 0;
    await assert.rejects(
      generateText({
        model: f.model,
        prompt: "x",
        maxRetries: 0,
        tools: {
          add: tool({
            inputSchema: z.object({ value: z.number() }),
            execute: () => {
              effects++;
              return 1;
            },
          }),
        },
      }),
      { code: "OPENAGENT_PROTOCOL_ERROR" },
    );
    assert.equal(effects, 0);
  });
}

for (const mode of ["abort", "return"] as const) {
  test(
    `OpenAgent ${mode} surfaces a remote cancellation failure`,
    { timeout: 3000 },
    async (t) => {
      const f = await fixture(
        t,
        [
          (response) => {
            event(response, "content", { content: answer + "partial" });
          },
        ],
        "Text",
        503,
      );
      const cancellation = new AbortController();
      const { stream } = await f.model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
        abortSignal: cancellation.signal,
      });
      const reader = stream.getReader();
      while (true) {
        const next = await reader.read();
        assert.equal(next.done, false);
        if (next.value?.type === "text-delta") break;
      }
      if (mode === "abort") {
        // Keep next() outstanding: return() alone would otherwise lose its error.
        const pending = reader.read();
        cancellation.abort();
        await assert.rejects(pending, {
          code: "OPENAGENT_CANCELLATION_FAILED",
        });
      } else {
        await assert.rejects(reader.cancel(), {
          code: "OPENAGENT_CANCELLATION_FAILED",
        });
      }
      reader.releaseLock();
      assert.equal(f.cancellations.length, 1);
    },
  );
}

test("OpenAgent reports cancellation failure instead of hiding it behind a malformed header", async (t) => {
  const f = await fixture(
    t,
    [
      (response) => {
        event(response, "content", { content: "invalid frame" });
      },
    ],
    "Text",
    503,
  );
  await assert.rejects(
    generateText({ model: f.model, prompt: "x", maxRetries: 0 }),
    { code: "OPENAGENT_CANCELLATION_FAILED" },
  );
  assert.equal(f.cancellations.length, 1);
});
