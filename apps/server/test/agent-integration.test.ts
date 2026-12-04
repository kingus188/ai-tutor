import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { REQUEST_MAX_BYTES } from "@ai-tutor/shared";
import { createApp } from "../src/app";
import { rejectInserts, testRepository } from "./support/database";

const base = "/api/v1/tutoring";
const usage = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
async function fixture(t: TestContext) {
  const { db, conversations } = await testRepository(t);
  let hold = false;
  const model = new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "a" });
          controller.enqueue({ type: "text-delta", id: "a", delta: "解答😀" });
          if (hold) {
            abortSignal!.addEventListener(
              "abort",
              () => controller.error(abortSignal!.reason),
              { once: true },
            );
            return;
          }
          controller.enqueue({ type: "text-end", id: "a" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage,
          });
          controller.close();
        },
      }),
    }),
  });
  const app = createApp({ model, conversations, streamEventFlushMs: 0 });
  const request = (
    path: string,
    method = "GET",
    body?: unknown,
    owner = "ruoyu:student:a",
  ) =>
    app.request(base + path, {
      method,
      headers: {
        "X-Agent-Owner": owner,
        Accept: "text/event-stream",
        "Content-Type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const chat = () =>
    request("/chat", "POST", {
      messages: [{ role: "user", content: "原问题" }],
      reasoning: true,
      studentContext: {
        grade: 7,
        gradeName: "初中一年级",
        displayName: "同学甲",
      },
    });
  return {
    db,
    model,
    conversations,
    request,
    chat,
    hold: (value: boolean) => {
      hold = value;
    },
  };
}

test("SSE commits the owned turn before done and places trusted background in the model prompt", async (t) => {
  const f = await fixture(t),
    response = await f.chat();
  const conversation = response.headers.get("X-Conversation-Id")!,
    execution = response.headers.get("X-Execution-Id")!;
  assert.match(response.headers.get("Content-Type")!, /^text\/event-stream/);
  const output = await response.text();
  assert.match(output, /event: text\ndata: .*解答😀/);
  assert.match(output, /event: done\ndata: /);
  assert.equal(
    (await f.conversations.detail("ruoyu:student:a", conversation)).messages.length,
    2,
  );
  assert.equal(
    (await f.conversations.executions.detail("ruoyu:student:a", execution)).status,
    "completed",
  );
  const prompt = JSON.stringify(f.model.doStreamCalls[0].prompt);
  assert.match(prompt, /同学甲/);
  assert.match(prompt, /初中一年级/);
  assert.doesNotMatch(prompt, /ruoyu:student:a/);
  const calls = f.model.doStreamCalls.length;
  const replay = await f.request(`/executions/${execution}/resume`, "POST", {});
  assert.match(await replay.text(), /event: done/);
  assert.equal(f.model.doStreamCalls.length, calls);
});

test("SSE never emits done on a history failure and recovery reuses the durable receipt", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t);
  const allowAnswers = await rejectInserts(
    f.db,
    "agent_messages",
    "NEW.role='assistant'",
  );
  const response = await f.chat(),
    id = response.headers.get("X-Execution-Id")!;
  const output = await response.text();
  assert.match(output, /event: error/);
  assert.doesNotMatch(output, /event: done/);
  assert.equal(
    (await f.conversations.executions.detail("ruoyu:student:a", id)).status,
    "failed",
  );
  await allowAnswers();
  const calls = f.model.doStreamCalls.length;
  const retry = await f.request(`/executions/${id}/resume`, "POST", {});
  assert.match(await retry.text(), /event: done/);
  assert.equal(f.model.doStreamCalls.length, calls);
});

test("execution ownership, explicit stop and resume preserve completed history boundaries", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t);
  f.hold(true);
  const response = await f.chat(),
    id = response.headers.get("X-Execution-Id")!;
  const conversationId = response.headers.get("X-Conversation-Id")!;
  const reader = response.body!.getReader();
  await reader.read();
  assert.equal(
    (await f.request(`/executions/${id}`, "GET", undefined, "other-student"))
      .status,
    404,
  );
  assert.equal(
    (await f.request(`/executions/${id}/stop`, "POST", {}, "other-student"))
      .status,
    404,
  );
  assert.equal(
    (await f.request(`/executions/${id}/resume`, "POST", {}, "other-student"))
      .status,
    404,
  );
  const stopped = await f.request(`/executions/${id}/stop`, "POST", {});
  assert.equal((await stopped.json()).status, "cancelled");
  await reader.cancel().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(
    (await f.conversations.detail("ruoyu:student:a", conversationId)).messages,
    [],
  );
  assert.equal((await f.conversations.list("ruoyu:student:a")).length, 0);
  assert.equal((await f.conversations.list("ruoyu:student:a", true)).length, 1);
  f.hold(false);
  const resumed = await f.request(`/executions/${id}/resume`, "POST", {});
  assert.match(await resumed.text(), /event: done/);
  assert.equal(
    (await f.conversations.detail("ruoyu:student:a", conversationId)).messages.length,
    2,
  );
});

test("a stopped execution cannot be resumed against a newer conversation revision", async (t) => {
  const f = await fixture(t),
    response = await f.chat();
  const conversationId = response.headers.get("X-Conversation-Id")!;
  await response.text();
  const turn = await f.conversations.begin("ruoyu:student:a", {
    conversationId,
    messages: [{ role: "user", content: "old" }],
  });
  const id = await f.conversations.executions.start(
    "ruoyu:student:a",
    conversationId,
    { messages: [{ role: "user", content: "old" }] },
    turn.revision,
  );
  await f.conversations.executions.fail(
    "ruoyu:student:a",
    id,
    "EXECUTION_INTERRUPTED",
  );
  turn.release();
  const newer = await f.conversations.begin("ruoyu:student:a", {
    conversationId,
    messages: [{ role: "user", content: "new" }],
  });
  newer.complete("new answer");
  newer.release();
  const calls = f.model.doStreamCalls.length;
  assert.equal(
    (await f.request(`/executions/${id}/resume`, "POST", {})).status,
    409,
  );
  assert.equal(f.model.doStreamCalls.length, calls);
});

test("completed execution metadata does not duplicate a valid large image or answer in history", async (t) => {
  const f = await fixture(t);
  const image = "data:image/png;base64," + Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==","base64"), Buffer.alloc(3_750_000)]).toString("base64");
  const response = await f.request("/chat", "POST", {
    messages: [{ role: "user", content: "photo", image }],
  });
  const id = response.headers.get("X-Conversation-Id")!;
  await response.text();
  const detail = await f.request(`/conversations/${id}?execution=true`);
  const text = await detail.text(),
    body = JSON.parse(text);
  assert.ok(Buffer.byteLength(text) < 8 * 1024 * 1024);
  assert.equal(body.messages[0].image, image);
  assert.equal(body.execution.input, undefined);
  assert.equal(body.execution.answer, "");
});

test("resume participates in the existing model rate limit before another provider call", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t);
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      calls++;
      throw new Error("synthetic");
    },
  });
  const app = createApp({
    model,
    conversations: f.conversations,
    rateLimit: { requestsPerMinute: 1, trustProxy: false },
  });
  const headers = {
    "Content-Type": "application/json",
    "X-Agent-Owner": "ruoyu:student:a",
  };
  const initial = await app.request(base + "/chat", {
    method: "POST",
    headers,
    body: JSON.stringify({ messages: [{ role: "user", content: "x" }] }),
  });
  assert.equal(initial.status, 502);
  const execution = initial.headers.get("X-Execution-Id")!;
  const before = calls;
  const resume = await app.request(base + `/executions/${execution}/resume`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(resume.status, 429);
  assert.equal(calls, before);
});

test("stopping an older execution cannot replace the latest turn and resuming an older one advances its order", async (t) => {
  const f = await fixture(t),
    owner = "ruoyu:student:a";
  const first = await f.conversations.begin(owner, {
    messages: [{ role: "user", content: "old" }],
  });
  const old = await f.conversations.executions.start(
    owner,
    first.id,
    { messages: [{ role: "user", content: "old" }] },
    first.revision,
  );
  await f.conversations.executions.fail(owner, old, "EXECUTION_INTERRUPTED");
  first.release();
  const next = await f.conversations.begin(owner, {
    conversationId: first.id,
    messages: [{ role: "user", content: "next" }],
  });
  const newer = await f.conversations.executions.start(
    owner,
    first.id,
    { messages: [{ role: "user", content: "next" }] },
    next.revision,
  );
  await f.conversations.executions.fail(owner, newer, "GENERATION_FAILED");
  next.release();
  await f.conversations.executions.start(
    owner,
    first.id,
    { messages: [{ role: "user", content: "old" }] },
    0,
    old,
  );
  assert.equal((await f.conversations.executions.latest(owner, first.id))!.id, old);
  await f.conversations.executions.fail(owner, old, "EXECUTION_INTERRUPTED");
  const final = await f.conversations.begin(owner, {
    conversationId: first.id,
    messages: [{ role: "user", content: "final" }],
  });
  const completed = await f.conversations.executions.start(
    owner,
    first.id,
    { messages: [{ role: "user", content: "final" }] },
    final.revision,
  );
  await final.complete("final answer", (tx) =>
    f.conversations.executions.complete(tx, owner, completed, "final answer"),
  );
  final.release();
  await f.conversations.executions.cancel(owner, old);
  assert.equal(
    (await f.conversations.executions.latest(owner, first.id))!.id,
    completed,
  );
});

test("a near-limit image history remains readable after adding the final answer", async (t) => {
  const f = await fixture(t),
    owner = "ruoyu:student:a";
  const initial = await f.conversations.begin(owner, {
    messages: [
      {
        role: "user",
        content: "one",
        image: "data:image/png;base64," + "A".repeat(5_000_000),
      },
    ],
  });
  initial.complete("first");
  initial.release();
  const previous = (await f.conversations.detail(owner, initial.id)).messages;
  const user = {
    role: "user" as const,
    content: "two",
    image: "data:image/png;base64,",
  };
  const request = { conversationId: initial.id, messages: [...previous, user] };
  user.image += "B".repeat(
    4 * Math.floor((REQUEST_MAX_BYTES - 20 - Buffer.byteLength(JSON.stringify(request))) / 4),
  );
  assert.ok(Math.abs(REQUEST_MAX_BYTES - 20 - Buffer.byteLength(JSON.stringify(request))) < 4);
  const next = await f.conversations.begin(owner, request);
  const id = await f.conversations.executions.start(
    owner,
    initial.id,
    request,
    next.revision,
  );
  await next.complete("x".repeat(100), (tx) =>
    f.conversations.executions.complete(tx, owner, id, "x".repeat(100)),
  );
  next.release();
  const detail = {
    ...(await f.conversations.detail(owner, initial.id)),
    execution: await f.conversations.executions.latest(owner, initial.id),
  };
  const bytes = Buffer.byteLength(JSON.stringify(detail));
  assert.ok(bytes > REQUEST_MAX_BYTES);
  assert.ok(bytes < REQUEST_MAX_BYTES * 2 + 65536);
  assert.equal(detail.messages[2].image, user.image);
});

test("oversized partial and complete answers fail before replacing the last valid checkpoint", async (t) => {
  const f = await fixture(t),
    owner = "ruoyu:student:a";
  const turn = await f.conversations.begin(owner, {
    messages: [{ role: "user", content: "x" }],
  });
  const id = await f.conversations.executions.start(
    owner,
    turn.id,
    { messages: [{ role: "user", content: "x" }] },
    turn.revision,
  );
  await f.conversations.executions.register(owner, id, () => {});
  f.conversations.executions.progress(owner, id, "valid partial");
  await f.conversations.executions.settled(id);
  assert.throws(
    () =>
      f.conversations.executions.progress(
        owner,
        id,
        "x".repeat(REQUEST_MAX_BYTES),
      ),
    /保存上限/,
  );
  assert.equal(
    (await f.conversations.executions.detail(owner, id)).answer,
    "valid partial",
  );
  await assert.rejects(async () => await turn.complete("x".repeat(REQUEST_MAX_BYTES)), /保存上限/);
  assert.deepEqual((await f.conversations.detail(owner, turn.id)).messages, []);
  f.conversations.executions.release(id);
  turn.release();
});
