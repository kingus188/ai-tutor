import assert from "node:assert/strict";
import { serve } from "@hono/node-server";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { APICallError, generateText, simulateReadableStream, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Hono } from "hono";
import { createApp, JSON_HEADERS } from "./test-app";
import { loadConfig } from "../src/config";
import { llmRateLimit } from "../src/http/llm-rate-limit";
import { llmUsageLimit } from "../src/infra/llm/usage-limit";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const finishReason = { unified: "stop", raw: undefined } as const;
const text = "<subject>数学</subject><question>1+1</question><answer>2</answer><steps>相加得到2</steps><points>加法</points>";

function mockModel(output = text) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({ content: [{ type: "text", text: output }], finishReason, usage, warnings: [] }),
    doStream: async () => ({
      stream: simulateReadableStream({ chunks: [
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "2" },
        { type: "text-end", id: "t" },
        { type: "finish", finishReason, usage },
      ] }),
    }),
  });
}

test("model routes share one IP bucket, ignore forged headers, and recover after expiry", async () => {
  let time = 0;
  const app = new Hono().use("*", llmRateLimit({ requestsPerMinute: 2, now: () => time }));
  app.all("*", (c) => c.json({ ok: true }));
  const request = (path: string, ip = "192.0.2.1", headers = {}) => app.request(`/api/v1${path}`, {
    method: "POST", headers,
  }, { incoming: { socket: { remoteAddress: ip } } });
  assert.equal((await request("/problems/recognize")).status, 200);
  assert.equal((await request("/tutoring/chat", "192.0.2.1", { "X-Real-IP": "192.0.2.2", "X-Forwarded-For": "192.0.2.3" })).status, 200);
  const blocked = await request("/problems/solve");
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("Retry-After"), "60");
  assert.equal((await blocked.json()).error.code, "RATE_LIMITED");
  assert.equal((await request("/llm/models/default/test")).status, 429);
  assert.equal((await request("/models")).status, 200);
  assert.equal((await request("/tutoring/chat", "192.0.2.2")).status, 200);
  time = 60_000;
  assert.equal((await request("/tutoring/chat")).status, 200);
});

test("proxy headers are trusted only when explicitly enabled for a loopback peer", async () => {
  const app = new Hono().use("*", llmRateLimit({ requestsPerMinute: 1, trustProxy: true }));
  app.post("/api/v1/tutoring/chat", (c) => c.json({ ok: true }));
  const request = (peer: string, forwarded: string) => app.request("/api/v1/tutoring/chat", {
    method: "POST", headers: { "X-Real-IP": forwarded },
  }, { incoming: { socket: { remoteAddress: peer } } });
  assert.equal((await request("127.0.0.1", "192.0.2.1")).status, 200);
  assert.equal((await request("::ffff:127.0.0.1", "192.0.2.1")).status, 429);
  assert.equal((await request("127.0.0.1", "192.0.2.2")).status, 200);
  assert.equal((await request("192.0.2.3", "192.0.2.4")).status, 200);
  assert.equal((await request("192.0.2.3", "192.0.2.5")).status, 429);
  assert.equal((await request("::1", "invalid")).status, 200);
  assert.equal((await request("::1", "also-invalid")).status, 429);
});

test("real Node connections cannot evade the rate limit with forged forwarding headers", async () => {
  const mock = mockModel();
  const app = createApp({ model: mock, rateLimit: { requestsPerMinute: 1, trustProxy: false } });
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/api/v1/problems/recognize`;
    for (const [ip, status] of [["192.0.2.1", 200], ["192.0.2.2", 429]] as const) {
      const response = await fetch(url, { method: "POST", headers: { ...JSON_HEADERS, "X-Real-IP": ip, "X-Forwarded-For": ip }, body: JSON.stringify({ text: "1+1" }) });
      assert.equal(response.status, status);
      await response.text();
    }
    assert.equal(mock.doGenerateCalls.length, 1);
  } finally {
    if ("closeAllConnections" in server) server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("daily quota persists across connections and restart, admits concurrent calls atomically, and rolls over at UTC midnight", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-tutor-quota-"));
  const path = join(dir, "usage.sqlite");
  let first = new DatabaseSync(path);
  const second = new DatabaseSync(path);
  let time = Date.UTC(2026, 9, 22, 23, 59);
  const mock = mockModel();
  const wrap = (db: DatabaseSync) => wrapLanguageModel({ model: mock, middleware: llmUsageLimit({ db, dailyCalls: 3, maxOutputTokens: 128, now: () => time }) });
  try {
    const models = [wrap(first), wrap(second)];
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => generateText({ model: models[i % 2], prompt: "test", maxRetries: 0 })));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 3);
    assert.equal(mock.doGenerateCalls.length, 3);
    first.close();
    first = new DatabaseSync(path);
    await assert.rejects(generateText({ model: wrap(first), prompt: "test" }), { code: "LLM_DAILY_LIMIT" });
    assert.equal(mock.doGenerateCalls.length, 3);
    time += 60_000;
    await generateText({ model: wrap(first), prompt: "test" });
    assert.equal(mock.doGenerateCalls.length, 4);
    assert.equal(first.prepare("SELECT calls FROM llm_daily_usage").get()!.calls, 1);
  } finally {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recognition, solving and streaming return the same quota error before dispatch", async () => {
  const db = new DatabaseSync(":memory:");
  const mock = mockModel();
  const model = wrapLanguageModel({ model: mock, middleware: llmUsageLimit({ db, dailyCalls: 1, maxOutputTokens: 128 }) });
  const app = createApp({ model });
  const post = (path: string, body: unknown) => app.request(`/api/v1${path}`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
  try {
    const stream = await post("/tutoring/chat", { messages: [{ role: "user", content: "1+1" }] });
    assert.equal(stream.status, 200);
    assert.equal(await stream.text(), "2");
    assert.equal(mock.doStreamCalls[0].maxOutputTokens, 128);
    for (const [path, body] of [
      ["/problems/recognize", { text: "1+1" }],
      ["/problems/solve", { subject: "数学", question: "1+1" }],
      ["/tutoring/chat", { messages: [{ role: "user", content: "1+1" }] }],
    ] as const) {
      const response = await post(path, body);
      assert.equal(response.status, 429);
      assert.equal((await response.json()).error.code, "LLM_DAILY_LIMIT");
    }
    assert.equal(mock.doGenerateCalls.length, 0);
    assert.equal(mock.doStreamCalls.length, 1);
  } finally { db.close(); }
});

test("output caps preserve lower limits, aborted calls consume nothing, and failed provider calls consume quota", async () => {
  const db = new DatabaseSync(":memory:");
  const mock = mockModel();
  const model = wrapLanguageModel({ model: mock, middleware: llmUsageLimit({ db, dailyCalls: 3, maxOutputTokens: 128 }) });
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(generateText({ model, prompt: "test", abortSignal: controller.signal }));
    assert.equal(db.prepare("SELECT count(*) AS n FROM llm_daily_usage").get()!.n, 0);
    await generateText({ model, prompt: "test", maxOutputTokens: 64 });
    await generateText({ model, prompt: "test", maxOutputTokens: 256 });
    assert.deepEqual(mock.doGenerateCalls.map((call) => call.maxOutputTokens), [64, 128]);
    const failed = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("upstream failed"); } });
    const failedModel = wrapLanguageModel({ model: failed, middleware: llmUsageLimit({ db, dailyCalls: 3, maxOutputTokens: 128 }) });
    await assert.rejects(generateText({ model: failedModel, prompt: "test" }), /upstream failed/);
    await assert.rejects(generateText({ model: failedModel, prompt: "test" }), { code: "LLM_DAILY_LIMIT" });
    assert.equal(failed.doGenerateCalls.length, 1);
  } finally { db.close(); }
});

test("chat and whole-worksheet routes share the global cap even with a legacy worksheet setting", async () => {
  const config = loadConfig({
    LLM_API_KEY: "test",
    LLM_MAX_OUTPUT_TOKENS: "16384",
    WORKSHEET_MAX_OUTPUT_TOKENS: "32768",
  });
  assert.equal("WORKSHEET_MAX_OUTPUT_TOKENS" in config, false);
  const db = new DatabaseSync(":memory:");
  const mock = mockModel('{"questions":[]}');
  const model = wrapLanguageModel({ model: mock, middleware: llmUsageLimit({
    db, dailyCalls: 2, maxOutputTokens: config.LLM_MAX_OUTPUT_TOKENS,
  }) });
  const key = "k".repeat(32);
  const app = createApp({ model, imageAnalysis: { key, modelId: "vision", enabledModels: () => [{ id: "vision" }] } });
  try {
    const chat = await app.request("/api/v1/tutoring/chat", {
      method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ messages: [{ role: "user", content: "1+1" }] }),
    });
    assert.equal(chat.status, 200);
    assert.equal(await chat.text(), "2");
    const worksheet = await app.request("/api/v1/problems/analyze-images", {
      method: "POST", headers: { ...JSON_HEADERS, "X-Emenda-Analysis-Key": key },
      body: JSON.stringify({ images: [{
        sourceId: "11111111-1111-4111-8111-111111111111",
        dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==",
        width: 3, height: 2, regions: [],
      }] }),
    });
    assert.equal(worksheet.status, 200);
    assert.equal(mock.doStreamCalls[0].maxOutputTokens, 16384);
    assert.equal(mock.doGenerateCalls[0].maxOutputTokens, 16384);
  } finally { db.close(); }
});

test("SDK retries reserve another attempt and cannot pass an exhausted daily quota", async () => {
  for (const path of ["/problems/recognize", "/tutoring/chat"]) {
    const db = new DatabaseSync(":memory:");
    const fail = async (): Promise<never> => {
      throw new APICallError({ message: "retryable upstream failure", url: "https://example.invalid", requestBodyValues: {}, statusCode: 503, isRetryable: true });
    };
    const mock = new MockLanguageModelV4({ doGenerate: fail, doStream: fail });
    const model = wrapLanguageModel({ model: mock, middleware: llmUsageLimit({ db, dailyCalls: 1, maxOutputTokens: 128 }) });
    const app = createApp({ model });
    try {
      const response = await app.request(`/api/v1${path}`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(path.includes("problems") ? { text: "test" } : { messages: [{ role: "user", content: "test" }] }) });
      assert.equal(response.status, 429);
      assert.equal((await response.json()).error.code, "LLM_DAILY_LIMIT");
      assert.equal(mock.doGenerateCalls.length + mock.doStreamCalls.length, 1);
      assert.equal(db.prepare("SELECT calls FROM llm_daily_usage").get()!.calls, 1);
    } finally { db.close(); }
  }
});
