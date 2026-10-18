import assert from "node:assert/strict";
import { test } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { createSealer } from "../src/infra/crypto/sealer";

const IMAGE = "data:image/png;base64,iVBORw0KGgo=";
const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
function setup() {
  const model = new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunks: [
    { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "继续" },
    { type: "text-end", id: "t" },
    { type: "finish", finishReason: { unified: "stop", raw: undefined }, logprobs: undefined, usage: USAGE },
  ] }) }) });
  const sealer = createSealer("synthetic-chat-contract-secret");
  const token = sealer.seal({ subject: "数学", question: "1+1", answer: "2", steps: "相加", points: "加法" });
  const app = createApp({ model, sealer });
  const post = (body: unknown) => app.request("/api/v1/tutoring/chat", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return { model, token, post };
}

test("chat accepts current roles, empty/untrimmed content, 80 entries and Unicode code-point limit", async () => {
  const { model, token, post } = setup();
  for (const messages of [
    [{ role: "user", content: "" }],
    [{ role: "assistant", content: "  保留空格  " }],
    [{ role: "user", content: "😀".repeat(2000) }],
    Array.from({ length: 80 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i}` })),
  ]) {
    const response = await post({ token, messages, ignored: true });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type")!, /^text\/plain; charset=utf-8/);
    assert.equal(response.headers.get("cache-control"), "no-store, no-transform");
    assert.equal(await response.text(), "继续");
    assert.equal(model.doStreamCalls.at(-1)!.prompt.length, messages.length + 1);
  }
  assert.deepEqual(model.doStreamCalls[1].prompt[1].content, [{ type: "text", text: "  保留空格  " }]);
});

test("chat rejects invalid history/token fields before streaming or calling the model", async () => {
  const { model, token, post } = setup();
  const user = { role: "user", content: "开始" };
  const invalid = [
    null, {}, { token, messages: [] }, { token, messages: Array(81).fill(user) },
    { token, messages: [{ ...user, content: "😀".repeat(2001) }] },
    { token, messages: [{ ...user, role: "system" }] }, { token, messages: [{ ...user, role: "tool" }] },
    { token, messages: [{ role: "user" }] }, { token, messages: [{ ...user, content: null }] },
    { token, messages: [{ ...user, image: null }] }, { token, messages: [{ ...user, image: "https://example.test/a.png" }] },
    { token: "", messages: [user] }, { token: null, messages: [user] },
  ];
  for (const body of invalid) {
    const response = await post(body);
    assert.equal(response.status, 400);
    assert.match(response.headers.get("content-type")!, /application\/json/);
    assert.equal((await response.json()).error.code, "INVALID_REQUEST");
  }
  assert.equal(model.doStreamCalls.length, 0);
});

test("only a final-entry user image is forwarded; earlier user images become text and assistant images are ignored", async () => {
  const { model, token, post } = setup();
  const messages = [
    { role: "user", content: "旧草稿", image: IMAGE },
    { role: "assistant", content: "教师文字", image: IMAGE },
    { role: "user", content: "", image: IMAGE },
  ];
  assert.equal(await (await post({ token, messages })).text(), "继续");
  const prompt = model.doStreamCalls[0].prompt;
  assert.deepEqual(prompt[1].content, [{ type: "text", text: "（学生上传过一张草稿图片）旧草稿" }]);
  assert.deepEqual(prompt[2].content, [{ type: "text", text: "教师文字" }]);
  assert.deepEqual((prompt[3].content as Array<{ type: string }>).map((part) => part.type), ["file", "text"]);
  assert.equal((prompt[3].content as Array<{ type: string; text?: string }>)[1].text, "这是我的草稿，帮我看看哪里错了");
  // Appending an assistant entry suppresses that user image; there is no backward search.
  assert.equal(await (await post({ token, messages: [...messages, { role: "assistant", content: "最后一条", image: IMAGE }] })).text(), "继续");
  const later = model.doStreamCalls[1].prompt;
  assert.deepEqual(later[3].content, [{ type: "text", text: "（学生上传过一张草稿图片）" }]);
  assert.deepEqual(later[4].content, [{ type: "text", text: "最后一条" }]);
});
