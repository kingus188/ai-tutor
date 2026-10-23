import assert from "node:assert/strict";
import { test } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";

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
  const app = createApp({ model });
  const post = (body: unknown) => app.request("/api/v1/tutoring/chat", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return { model, post };
}

test("chat accepts current roles, empty/untrimmed content, 80 entries and Unicode code-point limit", async () => {
  const { model, post } = setup();
  for (const messages of [
    [{ role: "user", content: "" }],
    [{ role: "assistant", content: "  保留空格  " }],
    [{ role: "user", content: "😀".repeat(2000) }],
    Array.from({ length: 80 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i}` })),
  ]) {
    const response = await post({ messages, ignored: true });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type")!, /^text\/plain; charset=utf-8/);
    assert.equal(response.headers.get("cache-control"), "no-store, no-transform");
    assert.equal(await response.text(), "继续");
    assert.equal(model.doStreamCalls.at(-1)!.prompt.length, messages.length + 1);
  }
  assert.deepEqual(model.doStreamCalls[1].prompt[1].content, [{ type: "text", text: "  保留空格  " }]);
});

test("chat rejects invalid history fields before streaming or calling the model", async () => {
  const { model, post } = setup();
  const user = { role: "user", content: "开始" };
  const invalid = [
    null, {}, { messages: [] }, { messages: Array(81).fill(user) },
    { messages: [{ ...user, content: "😀".repeat(2001) }] },
    { messages: [{ ...user, role: "system" }] }, { messages: [{ ...user, role: "tool" }] },
    { messages: [{ role: "user" }] }, { messages: [{ ...user, content: null }] },
    { messages: [{ ...user, image: null }] }, { messages: [{ ...user, image: "https://example.test/a.png" }] },
  ];
  for (const body of invalid) {
    const response = await post(body);
    assert.equal(response.status, 400);
    assert.match(response.headers.get("content-type")!, /application\/json/);
    assert.equal((await response.json()).error.code, "INVALID_REQUEST");
  }
  assert.equal(model.doStreamCalls.length, 0);
});

test("chat retains earlier user images so follow-up questions can still refer to the original problem", async () => {
  const { model, post } = setup();
  const messages = [
    { role: "user", content: "解这道题", image: IMAGE },
    { role: "assistant", content: "答案是2", image: IMAGE },
    { role: "user", content: "为什么？" },
  ];
  assert.equal(await (await post({ messages })).text(), "继续");
  const prompt = model.doStreamCalls[0].prompt;
  assert.deepEqual((prompt[1].content as Array<{ type: string }>).map((part) => part.type), ["file", "text"]);
  assert.deepEqual(prompt[2].content, [{ type: "text", text: "答案是2" }]);
  assert.deepEqual(prompt[3].content, [{ type: "text", text: "为什么？" }]);
  await (await post({ messages: [{ role: "user", content: "", image: IMAGE }] })).text();
  const imagePrompt = model.doStreamCalls[1].prompt[1].content as Array<{ text?: string }>;
  assert.equal(imagePrompt[1].text, "请直接解答图片中的题目，并说明解题步骤。");
});

test("complete answers longer than user messages remain valid follow-up context", async () => {
  const { model, post } = setup();
  const answer = "😀".repeat(20_000);
  const response = await post({ messages: [
    { role: "user", content: "请解题" }, { role: "assistant", content: answer }, { role: "user", content: "第二步为什么？" },
  ] });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(model.doStreamCalls.length, 1);
  assert.equal((await post({ messages: [{ role: "assistant", content: answer + "a" }] })).status, 400);
});

function reasoningSetup(tail: unknown[] = []) {
  const model = new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunks: [
    { type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", delta: "先看第1题" },
    { type: "reasoning-end", id: "r" },
    { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "### 第 1 题" },
    ...(tail.length ? tail : [
      { type: "text-end", id: "t" },
      { type: "finish", finishReason: { unified: "stop", raw: undefined }, logprobs: undefined, usage: USAGE },
    ]),
  ] as never }) }) });
  const app = createApp({ model });
  const post = (body: unknown) => app.request("/api/v1/tutoring/chat", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return { model, post };
}
const lines = (text: string) => text.trimEnd().split("\n").map((line) => JSON.parse(line));

test("reasoning mode streams NDJSON events with upstream thinking before the answer", async () => {
  const { post } = reasoningSetup();
  const response = await post({ messages: [{ role: "user", content: "开始" }], reasoning: true });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store, no-transform");
  assert.deepEqual(lines(await response.text()), [
    { type: "reasoning", text: "先看第1题" },
    { type: "text", text: "### 第 1 题" },
  ]);
});

test("plain text stays the default and omits upstream thinking", async () => {
  const { post } = reasoningSetup();
  for (const reasoning of [undefined, false]) {
    const response = await post({ messages: [{ role: "user", content: "开始" }], reasoning });
    assert.match(response.headers.get("content-type")!, /^text\/plain; charset=utf-8/);
    assert.equal(await response.text(), "### 第 1 题");
  }
});

test("reasoning mode works with models that return no thinking", async () => {
  const { post } = setup();
  const response = await post({ messages: [{ role: "user", content: "开始" }], reasoning: true });
  assert.deepEqual(lines(await response.text()), [{ type: "text", text: "继续" }]);
});

test("reasoning mode reports a broken stream as an error event", async (t) => {
  t.mock.method(console, "error", () => {});
  const { post } = reasoningSetup([{ type: "error", error: new Error("upstream") }]);
  const response = await post({ messages: [{ role: "user", content: "开始" }], reasoning: true });
  assert.equal(response.status, 200);
  assert.deepEqual(lines(await response.text()), [
    { type: "reasoning", text: "先看第1题" },
    { type: "text", text: "### 第 1 题" },
    { type: "error", code: "STREAM_INTERRUPTED", message: "连接中断了，请再发一次" },
  ]);
});

test("reasoning flag must be a boolean", async () => {
  const { model, post } = setup();
  const response = await post({ messages: [{ role: "user", content: "开始" }], reasoning: "yes" });
  assert.equal(response.status, 400);
  assert.equal(model.doStreamCalls.length, 0);
});
