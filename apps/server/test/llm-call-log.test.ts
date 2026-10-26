import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { APICallError, generateText, streamText, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Hono } from "hono";
import { createAuthenticatedApp as createApp, AUTH_HEADERS } from "./authenticated-app";
import { handleError } from "../src/http/errors";
import { callLabel, callLogMiddleware, CALL_LOG_RETENTION_DAYS, createCallLog, type CallLogEntry } from "../src/infra/llm/call-log";
import { adminRoutes, authRoutes } from "../src/modules/auth/auth.routes";
import { createAuthService } from "../src/modules/auth/auth.service";
import { llmAdminRoutes } from "../src/modules/llm-admin/llm-admin.routes";

const usage = (input: number, output: number) => ({
  inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: output, text: output, reasoning: undefined },
});
const finishReason = { unified: "stop", raw: undefined } as const;
const SECRET = "题目原文-secret-canary";
const DAY = 86_400_000;

// 每读一段推进时钟，首字和总耗时可以精确断言
function timedStream(clock: { now: number }, parts: Array<[number, unknown]>) {
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      const next = parts[index++];
      if (!next) return controller.close();
      clock.now += next[0];
      if ((next[1] as { type: string }).type === "throw") controller.error(new Error("socket reset"));
      else controller.enqueue(next[1]);
    },
  }, { highWaterMark: 0 }); // 不预读，时钟只在真正读取这一段时推进
}

function fixture() {
  const clock = { now: Date.UTC(2026, 9, 25, 2) };
  const db = new DatabaseSync(":memory:");
  const log = createCallLog({ db, now: () => clock.now });
  const instrument = (model: MockLanguageModelV4, modelId = "qwen") =>
    wrapLanguageModel({ model, middleware: callLogMiddleware({ log, modelId, now: () => clock.now }) });
  const rows = () => db.prepare("SELECT * FROM llm_calls ORDER BY id").all() as Record<string, unknown>[];
  return { clock, db, log, instrument, rows };
}

test("generate calls record operation, model, duration and tokens without content", async () => {
  const f = fixture();
  const model = new MockLanguageModelV4({
    modelId: "qwen3-vl-plus",
    doGenerate: async () => { f.clock.now += 1200; return { content: [{ type: "text", text: SECRET }], finishReason, usage: usage(30, 12), warnings: [] }; },
  });
  await generateText({ model: f.instrument(model), prompt: SECRET, providerOptions: callLabel("recognize") });
  const [row] = f.rows();
  assert.deepEqual({ ...row, id: undefined }, {
    id: undefined, at: Date.UTC(2026, 9, 25, 2), operation: "recognize", model_id: "qwen", model: "qwen3-vl-plus", mode: "generate",
    status: "ok", error: "", attempt: 1, first_output_ms: null, duration_ms: 1200, input_tokens: 30, output_tokens: 12,
  });
  assert.doesNotMatch(JSON.stringify(f.rows()), /secret-canary/);
  // 标注只在 aiTutor 命名空间，服务商的命名空间里没有它
  assert.deepEqual(model.doGenerateCalls[0]!.providerOptions, { aiTutor: { operation: "recognize", attempt: 1 } });
});

test("streams record first thinking or text output, total time and final usage", async () => {
  const f = fixture();
  const model = new MockLanguageModelV4({
    doStream: async () => ({ stream: timedStream(f.clock, [
      [100, { type: "stream-start", warnings: [] }],
      [400, { type: "reasoning-start", id: "r" }],
      [250, { type: "reasoning-delta", id: "r", delta: "想" }],
      [50, { type: "text-start", id: "t" }],
      [900, { type: "text-delta", id: "t", delta: SECRET }],
      [300, { type: "finish", finishReason, usage: usage(40, 80) }],
    ]) }),
  });
  const result = streamText({ model: f.instrument(model), prompt: "x", providerOptions: callLabel("chat") });
  assert.equal(await result.text, SECRET);
  const [row] = f.rows();
  assert.equal(row!.operation, "chat"); assert.equal(row!.mode, "stream"); assert.equal(row!.status, "ok");
  assert.equal(row!.first_output_ms, 750); assert.equal(row!.duration_ms, 2000);
  assert.equal(row!.input_tokens, 40); assert.equal(row!.output_tokens, 80);
});

test("failures keep only a short category, and cancellation is not an error", async () => {
  const f = fixture();
  const http = new MockLanguageModelV4({ doGenerate: async () => { throw new APICallError({ message: SECRET, url: "https://provider.test", requestBodyValues: {}, statusCode: 503, responseBody: SECRET, isRetryable: false }); } });
  await assert.rejects(generateText({ model: f.instrument(http), prompt: "x", maxRetries: 0, providerOptions: callLabel("solve") }));
  const broken = new MockLanguageModelV4({ doStream: async () => ({ stream: timedStream(f.clock, [
    [10, { type: "text-start", id: "t" }], [10, { type: "text-delta", id: "t", delta: "半" }], [10, { type: "throw" }],
  ]) }) });
  const failed = streamText({ model: f.instrument(broken), prompt: "x", providerOptions: callLabel("chat"), onError: () => {} });
  await failed.consumeStream();
  const errorPart = new MockLanguageModelV4({ doStream: async () => ({ stream: timedStream(f.clock, [
    [10, { type: "error", error: new Error(SECRET) }], [10, { type: "finish", finishReason, usage: usage(1, 0) }],
  ]) }) });
  await streamText({ model: f.instrument(errorPart), prompt: "x", onError: () => {} }).consumeStream();
  const controller = new AbortController();
  const slow = new MockLanguageModelV4({ doStream: async ({ abortSignal }) => ({ stream: new ReadableStream({
    start(c) { c.enqueue({ type: "text-start", id: "t" }); c.enqueue({ type: "text-delta", id: "t", delta: "第" }); abortSignal!.addEventListener("abort", () => c.error(abortSignal!.reason)); },
  }) }) });
  const cancelled = streamText({ model: f.instrument(slow), prompt: "x", abortSignal: controller.signal, onError: () => {}, providerOptions: callLabel("chat") });
  const reader = cancelled.textStream.getReader();
  assert.equal((await reader.read()).value, "第");
  controller.abort();
  await reader.read().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(f.rows().map((row) => [row.operation, row.status, row.error]), [
    ["solve", "error", "http_503"], ["chat", "error", "error"], ["unknown", "error", "error"], ["chat", "cancelled", "cancelled"],
  ]);
  assert.doesNotMatch(JSON.stringify(f.rows()), /secret-canary|provider\.test/);
});

test("consumer cancellation records once and releases the provider stream", async () => {
  const f = fixture();
  let released = false;
  const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({
    start(c) { c.enqueue({ type: "text-start", id: "t" }); c.enqueue({ type: "text-delta", id: "t", delta: "a" }); },
    cancel() { released = true; },
  }) }) });
  const { stream } = await f.instrument(model).doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }], providerOptions: callLabel("chat") });
  const reader = stream.getReader();
  await reader.read(); await reader.read();
  await reader.cancel();
  assert.equal(released, true);
  assert.deepEqual(f.rows().map((row) => [row.status, row.first_output_ms !== null]), [["cancelled", true]]);
});

test("stats group by model and operation with percentiles, fallbacks and today's quota", () => {
  const f = fixture();
  const base: CallLogEntry = { at: f.clock.now - 3600_000, operation: "chat", modelId: "qwen", model: "qwen3-vl-plus", mode: "stream", status: "ok", error: "", attempt: 1, firstOutputMs: 100, durationMs: 1000, inputTokens: 10, outputTokens: 20 };
  for (const firstOutputMs of [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]) f.log.record({ ...base, firstOutputMs, durationMs: firstOutputMs * 10 });
  f.log.record({ ...base, status: "error", error: "http_503", firstOutputMs: null, durationMs: 5, inputTokens: null, outputTokens: null });
  f.log.record({ ...base, modelId: "doubao", model: "doubao-vision", attempt: 2, operation: "recognize", mode: "generate", firstOutputMs: null });
  f.log.record({ ...base, at: f.clock.now - 30 * 3600_000 }); // 超出 24 小时窗口
  f.db.exec("CREATE TABLE llm_daily_usage(id INTEGER PRIMARY KEY, day TEXT NOT NULL, calls INTEGER NOT NULL); INSERT INTO llm_daily_usage VALUES (1, '2026-10-25', 37)");
  const stats = f.log.stats(24, 1000);
  assert.deepEqual(stats.quota, { day: "2026-10-25", used: 37, limit: 1000 });
  assert.equal(stats.retentionDays, CALL_LOG_RETENTION_DAYS);
  const qwen = stats.models.find((model) => model.modelId === "qwen")!;
  assert.deepEqual([qwen.calls, qwen.ok, qwen.errors, qwen.fallbacks], [11, 10, 1, 0]);
  assert.deepEqual([qwen.firstOutputP50Ms, qwen.firstOutputP90Ms, qwen.durationP50Ms, qwen.durationP90Ms], [500, 900, 5000, 9000]);
  assert.deepEqual([qwen.inputTokens, qwen.outputTokens], [100, 200]);
  const doubao = stats.models.find((model) => model.modelId === "doubao")!;
  assert.deepEqual([doubao.calls, doubao.fallbacks, doubao.firstOutputP50Ms, doubao.durationP50Ms], [1, 1, null, 1000]);
  assert.deepEqual(stats.operations, [{ operation: "chat", calls: 11, errors: 1 }, { operation: "recognize", calls: 1, errors: 0 }]);
  assert.equal(stats.recent.length, 13); assert.equal(stats.recent[0]!.modelId, "qwen");
  assert.equal(f.log.stats(48, 1000).models.find((model) => model.modelId === "qwen")!.calls, 12);
  // 过期的昨天额度显示为 0
  f.db.exec("UPDATE llm_daily_usage SET day='2026-10-24'");
  assert.equal(f.log.stats(24, 1000).quota.used, 0);
});

test("rows older than the retention period are pruned on write", () => {
  const f = fixture();
  const entry: CallLogEntry = { at: f.clock.now - (CALL_LOG_RETENTION_DAYS + 1) * DAY, operation: "chat", modelId: "qwen", model: "m", mode: "stream", status: "ok", error: "", attempt: 1, firstOutputMs: 1, durationMs: 1, inputTokens: 1, outputTokens: 1 };
  f.log.record(entry);
  f.log.record({ ...entry, at: f.clock.now - 2 * DAY });
  f.log.record({ ...entry, at: f.clock.now });
  assert.deepEqual(f.rows().map((row) => row.at), [f.clock.now - 2 * DAY, f.clock.now]);
});

test("write failures never break the model call", async () => {
  const f = fixture();
  f.db.exec("DROP TABLE llm_calls");
  const errors: unknown[] = [];
  const original = console.error; console.error = (...args: unknown[]) => { errors.push(args[0]); };
  try {
    const model = new MockLanguageModelV4({ doGenerate: async () => ({ content: [{ type: "text", text: "ok" }], finishReason, usage: usage(1, 1), warnings: [] }) });
    assert.equal((await generateText({ model: f.instrument(model), prompt: "x" })).text, "ok");
  } finally { console.error = original; }
  assert.deepEqual(errors, ["llm call log: write failed"]);
});

test("tutoring chat through the app is labelled as chat", async () => {
  const f = fixture();
  const model = new MockLanguageModelV4({ doStream: async () => ({ stream: timedStream(f.clock, [
    [5, { type: "text-start", id: "t" }], [5, { type: "text-delta", id: "t", delta: "答" }], [5, { type: "finish", finishReason, usage: usage(3, 1) }],
  ]) }) });
  const app = createApp({ model: f.instrument(model) });
  const response = await app.request("/api/v1/tutoring/chat", { method: "POST", headers: AUTH_HEADERS, body: JSON.stringify({ messages: [{ role: "user", content: SECRET }] }) });
  assert.equal(await response.text(), "答");
  assert.deepEqual(f.rows().map((row) => [row.operation, row.status, row.first_output_ms]), [["chat", "ok", 10]]);
  assert.doesNotMatch(JSON.stringify(f.rows()), /secret-canary/);
});

test("usage endpoint requires an administrator and validates the time range", async () => {
  const f = fixture();
  const dir = mkdtempSync(join(tmpdir(), "ai-tutor-llm-admin-"));
  const PASSWORD = "Initial-Password42!";
  const auth = createAuthService({ databasePath: join(dir, "auth.sqlite"), jwtSecret: "test-secret-which-is-at-least-32-characters", adminUsername: "admin", adminPassword: PASSWORD });
  try {
    const app = new Hono().onError(handleError);
    app.route("/auth", authRoutes(auth, { cookieSecure: false }));
    app.route("/admin", adminRoutes(auth, { routes: { "/llm": llmAdminRoutes({ log: f.log, dailyCallLimit: 1000 }) } }));
    const request = (path: string, method = "GET", body?: unknown, cookie?: string) => app.request(path, { method, headers: { ...AUTH_HEADERS, "X-Requested-With": "ai-tutor", ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const login = async (username: string) => (await request("/auth/login", "POST", { username, password: PASSWORD })).headers.get("set-cookie")!.split(";")[0]!;
    assert.equal((await request("/admin/llm/usage")).status, 401);
    await request("/auth/register", "POST", { username: "learner", displayName: "Learner", password: PASSWORD });
    assert.equal((await request("/admin/llm/usage", "GET", undefined, await login("learner"))).status, 403);
    const admin = await login("admin");
    f.log.record({ at: Date.now(), operation: "chat", modelId: "qwen", model: "m", mode: "stream", status: "ok", error: "", attempt: 1, firstOutputMs: 3, durationMs: 9, inputTokens: 1, outputTokens: 2 });
    const ok = await request("/admin/llm/usage?hours=168", "GET", undefined, admin);
    assert.equal(ok.status, 200); assert.equal(ok.headers.get("cache-control"), "no-store");
    const body = await ok.json();
    assert.equal(body.hours, 168); assert.equal(body.models[0].calls, 1);
    for (const hours of ["0", "721", "abc"]) assert.equal((await request(`/admin/llm/usage?hours=${hours}`, "GET", undefined, admin)).status, 400);
  } finally { auth.close(); rmSync(dir, { recursive: true, force: true }); }
});
