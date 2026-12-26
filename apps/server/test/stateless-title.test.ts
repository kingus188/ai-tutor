import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";

const question = { captions: [], imageCount: 2, answer: "利用勾股定理计算斜边长", model: "m1" };
function fixture(result: string) {
  const titleModel = new MockLanguageModelV4({ doGenerate: async () => ({
    content: [{ type: "text", text: result }],
    finishReason: { unified: "stop", raw: undefined },
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 1, text: 1, reasoning: undefined } },
    warnings: [],
  }) });
  const app = createApp({ model: new MockLanguageModelV4(), titleModel, rateLimit: { requestsPerMinute: 1, trustProxy: false } });
  const post = (body: unknown, headers = {}) => app.request("/api/v1/tutoring/title", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  return { post, titleModel };
}

test("a stateless photo title uses the supplied answer and no conversation store", async () => {
  const title = "利用勾股定理求斜边长度";
  const { post, titleModel } = fixture(JSON.stringify({ title }));
  const response = await post(question);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { title });
  const call = titleModel.doGenerateCalls[0]!;
  assert.match(JSON.stringify(call.prompt), /勾股定理计算斜边长/);
  assert.match(JSON.stringify(call.prompt), /imageCount/);
  assert.match(JSON.stringify(call.providerOptions), /m1/);
  assert.equal((await post(question)).status, 429);
});

test("a title request rejects browser access, image payloads and missing evidence", async () => {
  assert.equal((await fixture("").post(question, { Origin: "https://example.org" })).status, 403);
  for (const body of [{ ...question, image: "data:image/png;base64,AQID" }, { ...question, imageCount: 0 },
    { ...question, answer: "  " }, { ...question, model: "untrusted/id" }]) {
    const { post, titleModel } = fixture("");
    assert.equal((await post(body)).status, 400);
    assert.equal(titleModel.doGenerateCalls.length, 0);
  }
});

test("insufficient evidence and model errors allow the caller to retain its provisional title", async () => {
  assert.deepEqual(await (await fixture('{"title":null}').post(question)).json(), { title: null });
  assert.equal((await fixture("invalid").post(question)).status, 503);
});
