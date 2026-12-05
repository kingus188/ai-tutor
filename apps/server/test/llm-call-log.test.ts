import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { APICallError, generateText, streamText, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createApp, JSON_HEADERS } from "./test-app";
import { callLabel, callLogMiddleware, CALL_LOG_RETENTION_DAYS, createCallLog, type CallLogEntry } from "../src/infra/llm/call-log";
import { testDatabase } from "./support/database";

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

async function fixture(t: TestContext) {
  const clock = { now: Date.UTC(2026, 9, 25, 2) };
  const db = await testDatabase(t);
  const log = createCallLog({ db, now: () => clock.now });
  const activity = { active: 0 };
  const instrument = (model: MockLanguageModelV4, modelId = "qwen") =>
    wrapLanguageModel({ model, middleware: callLogMiddleware({ log, modelId, activity, now: () => clock.now }) });
  // Writes are queued; flush before reading.
  const rows = async () => {
    await log.flush();
    return db.query<Record<string, unknown>>("SELECT * FROM llm_calls ORDER BY id");
  };
  return { clock, db, log, activity, instrument, rows };
}

test("generate calls record operation, model, duration and tokens without content", async (t) => {
  const f = await fixture(t);
  const model = new MockLanguageModelV4({
    modelId: "qwen3-vl-plus",
    doGenerate: async () => { f.clock.now += 1200; return { content: [{ type: "text", text: SECRET }], finishReason, usage: usage(30, 12), warnings: [] }; },
  });
  await generateText({ model: f.instrument(model), prompt: SECRET, providerOptions: callLabel("recognize") });
  const [row] = (await f.rows());
  assert.deepEqual({ ...row, id: undefined }, {
    id: undefined, at: Date.UTC(2026, 9, 25, 2), operation: "recognize", model_id: "qwen", model: "qwen3-vl-plus", mode: "generate",
    status: "ok", error: "", attempt: 1, first_output_ms: null, duration_ms: 1200, input_tokens: 30, output_tokens: 12,
  });
  assert.doesNotMatch(JSON.stringify((await f.rows())), /secret-canary/);
  // 标注只在 aiTutor 命名空间，服务商的命名空间里没有它
  assert.deepEqual(model.doGenerateCalls[0]!.providerOptions, { aiTutor: { operation: "recognize", attempt: 1 } });
});

test("streams record first thinking or text output, total time and final usage", async (t) => {
  const f = await fixture(t);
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
  const [row] = (await f.rows());
  assert.equal(row!.operation, "chat"); assert.equal(row!.mode, "stream"); assert.equal(row!.status, "ok");
  assert.equal(row!.first_output_ms, 750); assert.equal(row!.duration_ms, 2000);
  assert.equal(row!.input_tokens, 40); assert.equal(row!.output_tokens, 80);
});

test("failures keep only a short category, and cancellation is not an error", async (t) => {
  const f = await fixture(t);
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
  assert.deepEqual((await f.rows()).map((row) => [row.operation, row.status, row.error]), [
    ["solve", "error", "http_503"], ["chat", "error", "error"], ["unknown", "error", "error"], ["chat", "cancelled", "cancelled"],
  ]);
  assert.doesNotMatch(JSON.stringify((await f.rows())), /secret-canary|provider\.test/);
});

test("an unreadable provider stream releases the active call and records its failure", async (t) => {
  const f = await fixture(t);
  const stream = new ReadableStream<never>();
  const reader = stream.getReader();
  try {
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream }) });
    await assert.rejects(async () => f.instrument(model).doStream({ prompt: [] }), TypeError);
    assert.equal(f.activity.active, 0);
    assert.deepEqual((await f.rows()).map(row => row.status), ["error"]);
  } finally {
    reader.releaseLock();
  }
});

test("consumer cancellation records once and releases the provider stream", async (t) => {
  const f = await fixture(t);
  let released = false;
  const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({
    start(c) { c.enqueue({ type: "text-start", id: "t" }); c.enqueue({ type: "text-delta", id: "t", delta: "a" }); },
    cancel() { released = true; },
  }) }) });
  const { stream } = await f.instrument(model).doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }], providerOptions: callLabel("chat") });
  const reader = stream.getReader();
  await reader.read(); await reader.read();
  assert.equal(f.activity.active, 1);
  await reader.cancel();
  assert.equal(f.activity.active, 0);
  assert.equal(released, true);
  assert.deepEqual((await f.rows()).map((row) => [row.status, row.first_output_ms !== null]), [["cancelled", true]]);
});

test("stats group by model and operation with percentiles and fallbacks", async (t) => {
  const f = await fixture(t);
  const base: CallLogEntry = { at: f.clock.now - 3600_000, operation: "chat", modelId: "qwen", model: "qwen3-vl-plus", mode: "stream", status: "ok", error: "", attempt: 1, firstOutputMs: 100, durationMs: 1000, inputTokens: 10, outputTokens: 20 };
  for (const firstOutputMs of [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]) f.log.record({ ...base, firstOutputMs, durationMs: firstOutputMs * 10 });
  f.log.record({ ...base, status: "error", error: "http_503", firstOutputMs: null, durationMs: 5, inputTokens: null, outputTokens: null });
  f.log.record({ ...base, modelId: "doubao", model: "doubao-vision", attempt: 2, operation: "recognize", mode: "generate", firstOutputMs: null });
  f.log.record({ ...base, at: f.clock.now - 30 * 3600_000 }); // 超出 24 小时窗口
  await f.log.flush();
  const stats = await f.log.stats(24);
  // No daily quota any more: nothing to report about one.
  assert.equal("quota" in stats, false);
  assert.equal(stats.retentionDays, CALL_LOG_RETENTION_DAYS);
  const qwen = stats.models.find((model) => model.modelId === "qwen")!;
  assert.deepEqual([qwen.calls, qwen.ok, qwen.errors, qwen.fallbacks], [11, 10, 1, 0]);
  assert.deepEqual([qwen.firstOutputP50Ms, qwen.firstOutputP90Ms, qwen.durationP50Ms, qwen.durationP90Ms], [500, 900, 5000, 9000]);
  assert.deepEqual([qwen.inputTokens, qwen.outputTokens], [100, 200]);
  const doubao = stats.models.find((model) => model.modelId === "doubao")!;
  assert.deepEqual([doubao.calls, doubao.fallbacks, doubao.firstOutputP50Ms, doubao.durationP50Ms], [1, 1, null, 1000]);
  assert.deepEqual(stats.operations, [{ operation: "chat", calls: 11, errors: 1 }, { operation: "recognize", calls: 1, errors: 0 }]);
  assert.equal(stats.recent.length, 13); assert.equal(stats.recent[0]!.modelId, "qwen");
  assert.equal((await f.log.stats(48)).models.find((model) => model.modelId === "qwen")!.calls, 12);
});

test("rows older than the retention period are pruned on write", async (t) => {
  const f = await fixture(t);
  const entry: CallLogEntry = { at: f.clock.now - (CALL_LOG_RETENTION_DAYS + 1) * DAY, operation: "chat", modelId: "qwen", model: "m", mode: "stream", status: "ok", error: "", attempt: 1, firstOutputMs: 1, durationMs: 1, inputTokens: 1, outputTokens: 1 };
  f.log.record(entry);
  f.log.record({ ...entry, at: f.clock.now - 2 * DAY });
  f.log.record({ ...entry, at: f.clock.now });
  assert.deepEqual((await f.rows()).map((row) => row.at), [f.clock.now - 2 * DAY, f.clock.now]);
});

test("write failures never break the model call", async (t) => {
  const f = await fixture(t);
  await f.db.run("DROP TABLE llm_calls");
  const errors: unknown[] = [];
  const original = console.error; console.error = (...args: unknown[]) => { errors.push(args[0]); };
  try {
    const model = new MockLanguageModelV4({ doGenerate: async () => ({ content: [{ type: "text", text: "ok" }], finishReason, usage: usage(1, 1), warnings: [] }) });
    assert.equal((await generateText({ model: f.instrument(model), prompt: "x" })).text, "ok");
    await f.log.flush();
  } finally { console.error = original; }
  assert.deepEqual(errors, ["llm call log: write failed"]);
});

test("tutoring chat through the app is labelled as chat", async (t) => {
  const f = await fixture(t);
  const model = new MockLanguageModelV4({ doStream: async () => ({ stream: timedStream(f.clock, [
    [5, { type: "text-start", id: "t" }], [5, { type: "text-delta", id: "t", delta: "答" }], [5, { type: "finish", finishReason, usage: usage(3, 1) }],
  ]) }) });
  const app = createApp({ model: f.instrument(model) });
  const response = await app.request("/api/v1/tutoring/chat", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ messages: [{ role: "user", content: SECRET }] }) });
  assert.equal(await response.text(), "答");
  assert.deepEqual((await f.rows()).map((row) => [row.operation, row.status, row.first_output_ms]), [["chat", "ok", 10]]);
  assert.doesNotMatch(JSON.stringify((await f.rows())), /secret-canary/);
});

test("private usage endpoint validates the time range and rejects browser requests", async (t) => {
  const f = await fixture(t);
  try {
    const app = createApp({ model: new MockLanguageModelV4(), llmAdmin: { log: f.log } });
    const request = (path: string) => app.request(`/api/v1/llm${path}`);
    assert.equal((await app.request("/api/v1/llm/usage", { headers: { Origin: "https://example.test" } })).status, 403);
    f.log.record({ at: Date.now(), operation: "chat", modelId: "qwen", model: "m", mode: "stream", status: "ok", error: "", attempt: 1, firstOutputMs: 3, durationMs: 9, inputTokens: 1, outputTokens: 2 });
    await f.log.flush();
    const ok = await request("/usage?hours=168");
    assert.equal(ok.status, 200); assert.equal(ok.headers.get("cache-control"), "no-store");
    const body = await ok.json();
    assert.equal(body.hours, 168); assert.equal(body.models[0].calls, 1);
    for (const hours of ["0", "721", "abc"]) assert.equal((await request(`/usage?hours=${hours}`)).status, 400);
  } finally { await f.db.close(); }
});
