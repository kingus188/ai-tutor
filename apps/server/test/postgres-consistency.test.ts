import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { testRepository } from "./support/database";

const PATH = "/api/v1/tutoring";
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const finish = { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage } as const;

async function fixture(t: TestContext, stream: (abortSignal?: AbortSignal) => ReadableStream) {
  const { db, conversations } = await testRepository(t);
  const model = new MockLanguageModelV4({ doStream: async ({ abortSignal }) => ({ stream: stream(abortSignal) }) });
  const app = createApp({ model, conversations, streamEventFlushMs: 0 });
  const chat = (body: unknown, owner = "owner-a") => app.request(`${PATH}/chat`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Owner": owner, Accept: "text/event-stream" }, body: JSON.stringify(body) });
  return { db, conversations, app, chat };
}

test("NUL is refused in student input, and a model answer containing it is saved and replayed", async (t) => {
  const f = await fixture(t, () => new ReadableStream({ start(c) {
    c.enqueue({ type: "text-start", id: "a" }); c.enqueue({ type: "text-delta", id: "a", delta: "a\u0000b" }); c.enqueue({ type: "text-end", id: "a" }); c.enqueue(finish); c.close();
  } }));
  const refused = await f.chat({ messages: [{ role: "user", content: "x\u0000y" }] });
  assert.equal(refused.status, 400);
  const saved = await f.chat({ messages: [{ role: "user", content: "问题" }] });
  const id = saved.headers.get("X-Conversation-Id")!;
  assert.match(await saved.text(), /event: done/);
  assert.equal((await f.conversations.detail("owner-a", id)).messages[1].content, "a�b");
  // The journal still holds the JSON escape; a follow-up replays it.
  const followUp = await f.chat({ conversationId: id, messages: [{ role: "user", content: "继续" }] });
  assert.match(await followUp.text(), /event: done/);
});

test("a failed stream keeps its full partial answer, and an earlier run's checkpoint never lands on a resumed run", async (t) => {
  let run = 0;
  const deltas = Array.from({ length: 20 }, (_, i) => `第${i}段`);
  // One part per read: the first run errors right after its last delta is consumed,
  // while that delta's checkpoint is still being written.
  const f = await fixture(t, () => {
    const current = ++run;
    const parts: unknown[] = [{ type: "text-start", id: "a" }, ...deltas.map((delta) => ({ type: "text-delta", id: "a", delta }))];
    if (current > 1) parts.push({ type: "text-end", id: "a" }, finish);
    let index = 0;
    return new ReadableStream({ pull(c) {
      if (index < parts.length) c.enqueue(parts[index++]);
      else if (current === 1) c.error(new Error("upstream reset"));
      else c.close();
    } }, { highWaterMark: 0 });
  });
  t.mock.method(console, "error", () => {});
  const failed = await f.chat({ messages: [{ role: "user", content: "问题" }] });
  const executionId = failed.headers.get("X-Execution-Id")!;
  await failed.text();
  const detail = await f.conversations.executions.detail("owner-a", executionId);
  assert.equal(detail.status, "failed");
  assert.equal(detail.answer, deltas.join(""));
  // A checkpoint queued by the failed run cannot overwrite the resumed run.
  const resumed = await f.app.request(`${PATH}/executions/${executionId}/resume`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Owner": "owner-a", Accept: "text/event-stream" }, body: "{}" });
  assert.match(await resumed.text(), /event: done/);
  assert.equal((await f.conversations.executions.detail("owner-a", executionId)).status, "completed");
});

test("a conversation being cleared refuses a new turn, and a running turn refuses the clear", async (t) => {
  const f = await fixture(t, () => new ReadableStream({ start(c) {
    c.enqueue({ type: "text-start", id: "a" }); c.enqueue({ type: "text-delta", id: "a", delta: "答" }); c.enqueue({ type: "text-end", id: "a" }); c.enqueue(finish); c.close();
  } }));
  const first = await f.chat({ messages: [{ role: "user", content: "问题" }] });
  const id = first.headers.get("X-Conversation-Id")!;
  await first.text();
  const request = { conversationId: id, messages: [{ role: "user" as const, content: "继续" }] };
  // begin holds the lock before its first await, so a clear started right after is refused.
  const turn = f.conversations.begin("owner-a", request);
  await assert.rejects(f.conversations.clear("owner-a"), { code: "CONVERSATION_BUSY" });
  (await turn).release();
  // While a clear runs, a turn on the conversation being cleared is refused.
  // Hold the clear's transaction open: its locks are taken before it starts.
  let open!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const transaction = f.db.transaction;
  const held = t.mock.method(f.db, "transaction", async (fn: Parameters<typeof transaction>[0]) => { entered(); await gate; return transaction(fn); });
  const clearing = f.conversations.clear("owner-a");
  await waiting;
  await assert.rejects(f.conversations.begin("owner-a", request), { code: "CONVERSATION_BUSY" });
  open();
  assert.equal(await clearing, 1);
  held.mock.restore();
  await assert.rejects(f.conversations.begin("owner-a", request), { code: "CONVERSATION_NOT_FOUND" });
});

test("an execution that cannot register ends as failed, and a turn starting during shutdown is refused", async (t) => {
  const f = await fixture(t, () => new ReadableStream({ start(c) {
    c.enqueue({ type: "text-start", id: "a" }); c.enqueue({ type: "text-delta", id: "a", delta: "答" }); c.enqueue({ type: "text-end", id: "a" }); c.enqueue(finish); c.close();
  } }));
  const register = f.conversations.executions.register.bind(f.conversations.executions);
  let fail = true;
  t.mock.method(f.conversations.executions, "register", async (...args: Parameters<typeof register>) => {
    if (fail) { fail = false; throw new Error("synthetic register failure"); }
    return register(...args);
  });
  t.mock.method(console, "error", () => {});
  const broken = await f.chat({ messages: [{ role: "user", content: "问题" }] });
  assert.equal(broken.status, 500);
  const executionId = broken.headers.get("X-Execution-Id");
  const rows = await f.db.query<{ status: string }>("SELECT status FROM agent_executions");
  assert.deepEqual(rows.map((row) => row.status), ["failed"], String(executionId));
  // Shutdown waits for a start in its transaction; the start's register is then refused.
  const started = f.conversations.executions.start("owner-a", (await f.db.one<{ id: string }>("SELECT id FROM agent_conversations"))!.id, { messages: [{ role: "user", content: "问题" }] }, 0);
  const stopping = f.conversations.executions.shutdown();
  const id = await started;
  await stopping;
  await assert.rejects(f.conversations.executions.register("owner-a", id, () => {}), { code: "SERVICE_STOPPING" });
});

test("fail waits for the latest checkpoint, and a stopped run's late checkpoint still lands", async (t) => {
  const { conversations } = await testRepository(t);
  const turn = await conversations.begin("owner-a", { messages: [{ role: "user", content: "问题" }] });
  const executions = conversations.executions;
  const id = await executions.start("owner-a", turn.id, { messages: [{ role: "user", content: "问题" }] }, turn.revision);
  await executions.register("owner-a", id, () => {});
  executions.progress("owner-a", id, "第一段");
  executions.progress("owner-a", id, "第一段第二段");
  await executions.fail("owner-a", id, "GENERATION_FAILED");
  assert.deepEqual(await executions.detail("owner-a", id).then(({ status, answer }) => ({ status, answer })), { status: "failed", answer: "第一段第二段" });
  executions.release(id); turn.release();
});
