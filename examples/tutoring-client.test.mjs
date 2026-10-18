import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { ApiError, createClient, createConversation, EXAMPLE_MESSAGES, FULL_SOLUTION, readReply } from "./tutoring-client.mjs";

const reply = (text) => new Response(text, { headers: { "content-type": "text/plain; charset=utf-8" } });

test("client preserves root/nested prefixes and opaque token with complete ordered history", async () => {
  assert.match(await readFile(new URL("../packages/shared/src/constants.ts", import.meta.url), "utf8"),
    new RegExp(`fullSolution: "${FULL_SOLUTION}"`));
  for (const prefix of ["", "/tutor", "/nested/tutor/"]) {
    const calls = [];
    const token = "opaque-test-value.do-not-parse";
    const client = createClient(`http://example.test${prefix}`, { fetchImpl: async (url, options) => {
      calls.push({ path: url.pathname, body: JSON.parse(options.body) });
      return reply(`回复${calls.length}😀`);
    } });
    const conversation = createConversation(client, token);
    for (const content of EXAMPLE_MESSAGES) await conversation.send(content);
    for (let i = 0; i < calls.length; i++) {
      assert.equal(calls[i].path, `${prefix.replace(/\/$/, "")}/api/v1/tutoring/chat`);
      assert.equal(calls[i].body.token, token);
      assert.deepEqual(calls[i].body.messages, conversation.messages.slice(0, i * 2 + 1));
    }
    assert.equal(calls.at(-1).body.messages.at(-1).content, FULL_SOLUTION);
    assert.equal(calls[2].body.messages.at(-1).role, "user");
    assert.equal(calls[2].body.messages.at(-1).content, EXAMPLE_MESSAGES[2]);
    assert.equal(conversation.messages.length, 8);
    const snapshot = conversation.messages;
    snapshot[0].content = "mutated";
    assert.equal(conversation.messages[0].content, EXAMPLE_MESSAGES[0]);
  }
});

test("UTF-8 survives every byte boundary and flushes buffered bytes at EOF", async () => {
  const text = "你😀好 café";
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const pieces = [];
  assert.equal(await readReply(new Response(body, { headers: { "content-type": "text/plain" } }), (piece) => pieces.push(piece)), text);
  assert.equal(pieces.join(""), text);
  assert.ok(!pieces.some((piece) => piece.includes("�")));
  assert.equal(body.locked, false);
  // An incomplete final code point uses TextDecoder's replacement behavior.
  assert.equal(await readReply(new Response(Uint8Array.of(0xe4), { headers: { "content-type": "text/plain" } })), "�");
});

test("JSON/gateway failures remain structured; unexpected success framing is rejected", async () => {
  const client = createClient("http://example.test/tutor", { fetchImpl: async () =>
    new Response(JSON.stringify({ error: { code: "PROBLEM_TOKEN_INVALID", message: "invalid" } }), { status: 400 }) });
  await assert.rejects(client.chat({}), (error) => error instanceof ApiError && error.status === 400 && error.code === "PROBLEM_TOKEN_INVALID");
  await assert.rejects(readReply(new Response("gateway", { status: 504 })), (error) => error.code === "HTTP_ERROR" && error.status === 504);
  await assert.rejects(readReply(new Response("data: text", { headers: { "content-type": "text/event-stream" } })), /Expected text\/plain/);
});

test("callback failure cancels/releases reader and failed/cancelled turns can be retried", async () => {
  let cancelled = 0;
  const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("partial")); }, cancel() { cancelled++; } });
  await assert.rejects(readReply(new Response(body, { headers: { "content-type": "text/plain" } }), () => { throw new Error("stop"); }), /stop/);
  assert.equal(cancelled, 1);
  assert.equal(body.locked, false);
  const abort = new AbortController();
  let calls = 0;
  const conversation = createConversation({ chat: async (_request, { signal }) => {
    calls++;
    signal?.throwIfAborted();
    return "complete";
  } }, "opaque");
  abort.abort();
  await assert.rejects(conversation.send("retry", { signal: abort.signal }), { name: "AbortError" });
  assert.deepEqual(conversation.messages, []);
  await conversation.send("retry");
  assert.equal(calls, 2);
  assert.deepEqual(conversation.messages, [{ role: "user", content: "retry" }, { role: "assistant", content: "complete" }]);
});

test("one conversation cannot race its history or silently drop old turns", async () => {
  let release;
  const conversation = createConversation({ chat: () => new Promise((resolve) => { release = resolve; }) }, "opaque");
  const pending = conversation.send("first");
  await assert.rejects(conversation.send("racing"), /current reply/);
  release("done");
  await pending;
  const full = createConversation({ chat: async () => "done" }, "opaque");
  for (let i = 0; i < 40; i++) await full.send(`${i}`);
  await assert.rejects(full.send("overflow"), /History is full/);
  assert.equal(full.messages.length, 80);
});
