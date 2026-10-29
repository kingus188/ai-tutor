import assert from "node:assert/strict";
import { test } from "node:test";
import { getEventListeners, once } from "node:events";
import { serve } from "@hono/node-server";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { createRuoyuApp } from "../src/modules/integration/ruoyu.app";
import {
  createAllowedClients,
  isAllowedClient,
} from "../src/modules/integration/allowed-clients";
import { loadConfig } from "../src/config";
import { createAuthenticatedApp, AUTH_HEADERS } from "./authenticated-app";
import { createAuthService } from "../src/modules/auth/auth.service";

const HEADERS = { "Content-Type": "application/json" };
const PATH = "/api/v1/tutoring/chat";
const USER = { role: "user", content: "为什么？" };
const USAGE = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const FINISH = {
  type: "finish",
  finishReason: { unified: "stop", raw: undefined },
  logprobs: undefined,
  usage: USAGE,
} as const;
function model() {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [
        {
          type: "text",
          text: "<subject>数学</subject><question>x+1=3</question><answer>x=2</answer><steps>两边减1</steps><points>方程</points>",
        },
      ],
      finishReason: { unified: "stop", raw: undefined },
      usage: USAGE,
      warnings: [],
    }),
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "reasoning-start", id: "r" },
          { type: "reasoning-delta", id: "r", delta: "先计算" },
          { type: "reasoning-end", id: "r" },
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "答案是2" },
          { type: "text-end", id: "t" },
          FINISH,
        ],
      }),
    }),
  });
}
const post = (
  app: ReturnType<typeof createApp>,
  body: unknown,
  path = PATH,
  headers: HeadersInit = HEADERS,
  signal?: AbortSignal,
) =>
  app.request(path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });

test("Ruoyu listener is disabled by default and invalid/conflicting ports fail startup", () => {
  const base = {
    LLM_API_KEY: "synthetic-key",
    AUTH_JWT_SECRET: "x".repeat(32),
  };
  assert.equal(loadConfig(base).RUOYU_COMPAT_PORT, 0);
  assert.equal(
    loadConfig({
      ...base,
      RUOYU_COMPAT_PORT: "8788",
      RUOYU_COMPAT_ALLOWED_IPS: "192.168.31.20",
    }).RUOYU_COMPAT_PORT,
    8788,
  );
  for (const port of ["-1", "65536", "1.5", "invalid", "8787"]) {
    assert.throws(
      () => loadConfig({ ...base, RUOYU_COMPAT_PORT: port }),
      /RUOYU_COMPAT_PORT/,
    );
  }
});

test("a published compatibility listener requires a valid source allowlist", () => {
  const base = {
    LLM_API_KEY: "synthetic-key",
    AUTH_JWT_SECRET: "x".repeat(32),
    RUOYU_COMPAT_PORT: "8788",
  };
  // Loopback-only binding needs no allowlist.
  const loopback = loadConfig({ ...base, RUOYU_COMPAT_HOST: "127.0.0.1" });
  assert.equal(loopback.RUOYU_COMPAT_HOST, "127.0.0.1");
  assert.deepEqual(loopback.RUOYU_COMPAT_ALLOWED_IPS, []);
  // All interfaces by default, so `docker run -p` reaches it directly.
  const published = loadConfig({
    ...base,
    RUOYU_COMPAT_ALLOWED_IPS: " 192.168.31.20, 172.16.0.0/12 ,fd00::/8",
  });
  assert.equal(published.RUOYU_COMPAT_HOST, "0.0.0.0");
  assert.deepEqual(published.RUOYU_COMPAT_ALLOWED_IPS, [
    "192.168.31.20",
    "172.16.0.0/12",
    "fd00::/8",
  ]);
  // A disabled listener does not need an allowlist, whatever its host.
  assert.equal(
    loadConfig({ ...base, RUOYU_COMPAT_PORT: "0", RUOYU_COMPAT_HOST: "::" })
      .RUOYU_COMPAT_PORT,
    0,
  );
  for (const env of [
    {},
    { RUOYU_COMPAT_HOST: "0.0.0.0" },
    { RUOYU_COMPAT_HOST: "::" },
    { RUOYU_COMPAT_HOST: "localhost" },
    { RUOYU_COMPAT_ALLOWED_IPS: "10.0.0.300" },
    { RUOYU_COMPAT_ALLOWED_IPS: "10.0.0.0/33" },
    { RUOYU_COMPAT_ALLOWED_IPS: "bff.lan" },
  ]) {
    assert.throws(() => loadConfig({ ...base, ...env }), /RUOYU_COMPAT_/);
  }
});

test("source allowlist matches peer addresses and always allows loopback", () => {
  const list = createAllowedClients([
    "192.168.31.20",
    "172.16.0.0/12",
    "fd00::/8",
  ]);
  for (const address of [
    "192.168.31.20",
    "::ffff:192.168.31.20",
    "172.17.0.1",
    "fd12::1",
    "127.0.0.1",
    "::ffff:127.0.0.1",
    "::1",
  ]) {
    assert.equal(isAllowedClient(list, address), true, address);
  }
  for (const address of ["192.168.31.21", "10.0.0.1", "fe80::1", "", "x"]) {
    assert.equal(isAllowedClient(list, address), false, address);
  }
});

test("allowlisted compatibility app rejects other peers before any model work", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const llm = model();
  const app = createRuoyuApp({
    model: llm,
    allowedClients: createAllowedClients(["192.168.31.20"]),
  });
  const from = (remoteAddress: string) => ({
    incoming: { socket: { remoteAddress } },
  });
  const request = (remoteAddress: string, path = PATH) =>
    app.request(
      path,
      {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({ messages: [USER] }),
      },
      from(remoteAddress),
    );
  const rejected = await request("192.168.31.99");
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).error.code, "CLIENT_REJECTED");
  assert.equal(
    (await app.request("/health", {}, from("10.0.0.1"))).status,
    403,
  );
  // Forwarding headers cannot impersonate an allowed source.
  assert.equal(
    (
      await app.request(
        "/health",
        {
          headers: {
            "X-Real-IP": "192.168.31.20",
            "X-Forwarded-For": "192.168.31.20",
          },
        },
        from("10.0.0.1"),
      )
    ).status,
    403,
  );
  // Without a socket peer (no Node server binding) nothing is trusted.
  assert.equal((await app.request("/health")).status, 403);
  // Repeated rejections from one source are logged once per window.
  assert.deepEqual(
    warn.mock.calls.map((call) => String(call.arguments[0]).split(";")[0]),
    [
      "Ruoyu compatibility rejected client 192.168.31.99",
      "Ruoyu compatibility rejected client 10.0.0.1",
      "Ruoyu compatibility rejected client unknown",
    ],
  );
  assert.equal(llm.doStreamCalls.length, 0);
  const allowed = await request("::ffff:192.168.31.20");
  assert.equal(allowed.status, 200);
  assert.equal(await allowed.text(), "答案是2");
  assert.equal(
    (await app.request("/health", {}, from("127.0.0.1"))).status,
    200,
  );
});

test("unchanged Ruoyu full-history requests stream without credentials or persistence", async () => {
  const llm = model();
  const auth = createAuthService({
    databasePath: ":memory:",
    jwtSecret: "x".repeat(32),
    adminUsername: "compat-test",
    adminPassword: "Synthetic-Compat-2026!",
  });
  const native = createApp({ model: llm, auth });
  const app = createRuoyuApp({ model: llm, ndjsonFlushMs: 0 });
  try {
    assert.equal((await post(native, { messages: [USER] })).status, 401);
    const before = auth.database
      .prepare("SELECT count(*) AS n FROM tutoring_conversations")
      .get();
    const messages = [
      { role: "user", content: "题目", image: "data:image/png;base64,QUJD" },
      { role: "assistant", content: "答案是2" },
      USER,
    ];
    const plain = await post(app, { messages, model: "qwen" });
    assert.equal(plain.status, 200);
    assert.equal(
      plain.headers.get("Content-Type"),
      "text/plain; charset=utf-8",
    );
    assert.equal(plain.headers.get("Cache-Control"), "no-store, no-transform");
    assert.equal(plain.headers.get("X-Conversation-Id"), null);
    assert.equal(plain.headers.get("Set-Cookie"), null);
    assert.equal(await plain.text(), "答案是2");
    const prompt = llm.doStreamCalls[0].prompt;
    assert.equal(prompt.length, 4);
    assert.equal(prompt[1].role, "user");
    assert.ok(JSON.stringify(prompt[1]).includes('"type":"file"'));
    assert.deepEqual(prompt[2].content, [{ type: "text", text: "答案是2" }]);
    const thinking = await post(app, { messages, reasoning: true });
    assert.equal(
      thinking.headers.get("Content-Type"),
      "application/x-ndjson; charset=utf-8",
    );
    assert.deepEqual(
      (await thinking.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      [
        { type: "reasoning", text: "先计算" },
        { type: "text", text: "答案是2" },
      ],
    );
    const independent = await post(app, { messages: [USER] });
    await independent.text();
    assert.equal(llm.doStreamCalls[2].prompt.length, 2);
    assert.deepEqual(
      auth.database
        .prepare("SELECT count(*) AS n FROM tutoring_conversations")
        .get(),
      before,
    );
  } finally {
    auth.close();
  }
});

test("recognition, solve and catalog retain the unchanged BFF response contracts", async () => {
  const app = createRuoyuApp({
    model: model(),
    modelCatalog: () => [{ id: "qwen", label: "通义" }],
  });
  assert.deepEqual(
    await (
      await post(app, { text: "x+1=3" }, "/api/v1/problems/recognize")
    ).json(),
    { subject: "数学", question: "x+1=3" },
  );
  assert.deepEqual(
    await (
      await post(
        app,
        { subject: "数学", question: "x+1=3" },
        "/api/v1/problems/solve",
      )
    ).json(),
    { answer: "x=2", steps: "两边减1", points: "方程" },
  );
  const catalog = await app.request("/api/v1/models");
  assert.equal(catalog.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await catalog.json(), {
    models: [{ id: "qwen", label: "通义" }],
  });
});

test("public APIs still require authentication, while the compatibility app has no private-data routes", async () => {
  const llm = model();
  const publicApp = createApp({ model: llm });
  for (const [path, body] of [
    [PATH, { messages: [USER] }],
    ["/api/v1/problems/recognize", { text: "x" }],
    ["/api/v1/problems/solve", { subject: "数学", question: "x" }],
  ] as const) {
    assert.equal((await post(publicApp, body, path)).status, 401);
  }
  const compat = createRuoyuApp({ model: llm });
  for (const path of [
    "/api/v1/tutoring/conversations",
    "/api/v1/tutoring/conversations/123",
    "/api/v1/admin/users",
    "/api/v1/auth/me",
    "/api/v1/uploads",
    "/api/v1/learning/students",
  ]) {
    assert.equal((await compat.request(path)).status, 404, path);
  }
  assert.equal(llm.doStreamCalls.length + llm.doGenerateCalls.length, 0);
});

test("native cookie sessions still persist and require the existing CSRF header", async () => {
  const app = createAuthenticatedApp({ model: model() });
  const saved = await post(app, { messages: [USER] }, PATH, AUTH_HEADERS);
  assert.equal(saved.status, 200);
  assert.ok(saved.headers.get("X-Conversation-Id"));
  await saved.text();
  const headers = new Headers(AUTH_HEADERS);
  headers.delete("X-Requested-With");
  assert.equal(
    (await post(app, { messages: [USER] }, PATH, headers)).status,
    403,
  );
});

test("private integration enforces schema, content type, browser exclusion, rate and body limits", async () => {
  const llm = model();
  const app = createRuoyuApp({ model: llm });
  for (const body of [
    { messages: [] },
    { messages: [{ ...USER, role: "system" }] },
    { messages: [{ ...USER, content: "x".repeat(2001) }] },
    {
      messages: [USER],
      conversationId: "00000000-0000-4000-8000-000000000000",
    },
  ]) {
    const response = await post(app, body);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "INVALID_REQUEST");
  }
  assert.equal(
    (
      await post(app, { messages: [USER] }, PATH, {
        ...HEADERS,
        "Content-Type": "text/plain",
      })
    ).status,
    415,
  );
  const browserHeaders: Record<string, string>[] = [
    { Origin: "https://example.test" },
    { Origin: "null" },
    { "Sec-Fetch-Site": "same-origin" },
    { "Sec-Fetch-Site": "cross-site" },
  ];
  for (const headers of browserHeaders) {
    assert.equal(
      (await post(app, { messages: [USER] }, PATH, { ...HEADERS, ...headers }))
        .status,
      403,
    );
  }
  for (const path of ["/health", "/api/v1/models"]) {
    assert.equal(
      (await app.request(path, { headers: { Origin: "https://example.test" } }))
        .status,
      403,
    );
  }
  assert.equal(llm.doStreamCalls.length, 0);
  const limited = createRuoyuApp({
    model: llm,
    rateLimit: { requestsPerMinute: 1, trustProxy: false },
  });
  assert.equal((await post(limited, { messages: [] })).status, 400);
  assert.equal((await post(limited, { messages: [] })).status, 429);
  assert.equal(
    (
      await post(app, {
        messages: [USER],
        ignored: "x".repeat(8 * 1024 * 1024),
      })
    ).status,
    413,
  );
});

test("private stream failures preserve JSON and NDJSON error contracts", async () => {
  const failed = new MockLanguageModelV4({
    doStream: async () => {
      throw new Error("synthetic-private-upstream");
    },
  });
  const response = await post(createRuoyuApp({ model: failed }), {
    messages: [USER],
  });
  assert.equal(response.status, 502);
  const body = await response.text();
  assert.equal(JSON.parse(body).error.code, "LLM_UNAVAILABLE");
  assert.ok(!body.includes("synthetic-private-upstream"));
  const interrupted = new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "部分答案" },
          { type: "error", error: new Error("synthetic-private-upstream") },
        ],
      }),
    }),
  });
  const partial = await post(
    createRuoyuApp({ model: interrupted, ndjsonFlushMs: 0 }),
    { messages: [USER], reasoning: true },
  );
  assert.equal(partial.status, 200);
  assert.deepEqual(
    (await partial.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    [
      { type: "text", text: "部分答案" },
      {
        type: "error",
        code: "STREAM_INTERRUPTED",
        message: "连接中断了，请再发一次",
      },
    ],
  );
});

test("private cancellation reaches the provider and removes request listeners", async () => {
  let started!: () => void;
  const start = new Promise<void>((resolve) => {
    started = resolve;
  });
  let aborted!: () => void;
  const abort = new Promise<void>((resolve) => {
    aborted = resolve;
  });
  const llm = new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => {
      const stream = new ReadableStream({
        start(controller) {
          abortSignal!.addEventListener(
            "abort",
            () => {
              aborted();
              controller.error(abortSignal!.reason);
            },
            { once: true },
          );
          controller.enqueue({ type: "text-start", id: "t" });
          controller.enqueue({ type: "text-delta", id: "t", delta: "开始" });
          started();
        },
      });
      return { stream };
    },
  });
  const app = createRuoyuApp({ model: llm });
  const controller = new AbortController();
  const request = new Request(`http://localhost${PATH}`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ messages: [USER] }),
    signal: controller.signal,
  });
  const pending = app.request(request);
  await start;
  const response = await pending;
  const reader = response.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /开始/);
  controller.abort();
  await abort;
  try {
    while (!(await reader.read()).done) {
      /* Drain cleanup. */
    }
  } catch {
    /* Aborted stream. */
  }
  assert.equal(getEventListeners(request.signal, "abort").length, 0);
});

test("unchanged BFF headers work over real loopback HTTP, isolated from public auth", async () => {
  const llm = model();
  const server = serve({
    fetch: createRuoyuApp({ model: llm, ndjsonFlushMs: 0 }).fetch,
    port: 0,
    hostname: "127.0.0.1",
  });
  if (!server.listening) await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    assert.equal(address.address, "127.0.0.1");
    const base = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${base}${PATH}`, {
      method: "POST",
      headers: { ...HEADERS, Accept: "application/x-ndjson, text/plain" },
      body: JSON.stringify({ messages: [USER], reasoning: true }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /"type":"text","text":"答案是2"/);
    assert.equal((await fetch(`${base}/api/v1/admin/users`)).status, 404);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      if ("closeAllConnections" in server) server.closeAllConnections();
    });
  }
});
