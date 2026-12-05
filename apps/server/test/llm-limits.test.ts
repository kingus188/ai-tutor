import assert from "node:assert/strict";
import { serve } from "@hono/node-server";
import { once } from "node:events";
import { test } from "node:test";
import { APICallError, generateText, simulateReadableStream, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Hono } from "hono";
import { createApp, JSON_HEADERS } from "./test-app";
import { loadConfig } from "../src/config";
import { llmRateLimit } from "../src/http/llm-rate-limit";
import { llmOutputLimit } from "../src/infra/llm/output-limit";
import { TEST_STORAGE_ENV } from "./support/database";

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

test("output caps preserve lower limits, aborted calls stop before dispatch, and failures are not counted against anything", async () => {
  const mock = mockModel();
  const model = wrapLanguageModel({ model: mock, middleware: llmOutputLimit({ maxOutputTokens: 128 }) });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(generateText({ model, prompt: "test", abortSignal: controller.signal }));
  assert.equal(mock.doGenerateCalls.length, 0);
  await generateText({ model, prompt: "test" });
  await generateText({ model, prompt: "test", maxOutputTokens: 64 });
  await generateText({ model, prompt: "test", maxOutputTokens: 256 });
  assert.deepEqual(mock.doGenerateCalls.map((call) => call.maxOutputTokens), [128, 64, 128]);
  // No daily quota: repeated failures never lock calls out.
  const failed = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("upstream failed"); } });
  const failedModel = wrapLanguageModel({ model: failed, middleware: llmOutputLimit({ maxOutputTokens: 128 }) });
  for (let i = 0; i < 3; i++) await assert.rejects(generateText({ model: failedModel, prompt: "test", maxRetries: 0 }), /upstream failed/);
  assert.equal(failed.doGenerateCalls.length, 3);
});
test("chat and whole-worksheet routes share the global cap even with a legacy worksheet setting", async () => {
  const config = loadConfig({
    LLM_API_KEY: "test",
    ...TEST_STORAGE_ENV,
    LLM_MAX_OUTPUT_TOKENS: "16384",
    WORKSHEET_MAX_OUTPUT_TOKENS: "32768",
  });
  assert.equal("WORKSHEET_MAX_OUTPUT_TOKENS" in config, false);
  const mock = mockModel('{"questions":[]}');
  const model = wrapLanguageModel({ model: mock, middleware: llmOutputLimit({ maxOutputTokens: config.LLM_MAX_OUTPUT_TOKENS }) });
  const key = "k".repeat(32);
  const app = createApp({ model, imageAnalysis: { key, modelId: "vision", enabledModels: () => [{ id: "vision" }] } });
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
});

