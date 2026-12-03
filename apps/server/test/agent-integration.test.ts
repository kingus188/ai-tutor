import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { REQUEST_MAX_BYTES } from "@ai-tutor/shared";
import { createApp } from "../src/app";
import { openAgentDatabase } from "../src/infra/db/agent.database";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";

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
function fixture(t: TestContext) {
  const db = openAgentDatabase(":memory:");
  t.after(() => db.close());
  const conversations = new ConversationRepository(db);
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
  const f = fixture(t),
    response = await f.chat();
  const conversation = response.headers.get("X-Conversation-Id")!,
    execution = response.headers.get("X-Execution-Id")!;
  assert.match(response.headers.get("Content-Type")!, /^text\/event-stream/);
  const output = await response.text();
  assert.match(output, /event: text\ndata: .*解答😀/);
  assert.match(output, /event: done\ndata: /);
  assert.equal(
    f.conversations.detail("ruoyu:student:a", conversation).messages.length,
    2,
  );
  assert.equal(
    f.conversations.executions.detail("ruoyu:student:a", execution).status,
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
  const f = fixture(t);
  f.db.exec(
    "CREATE TRIGGER reject_answer BEFORE INSERT ON agent_messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT, 'synthetic'); END;",
  );
  const response = await f.chat(),
    id = response.headers.get("X-Execution-Id")!;
  const output = await response.text();
  assert.match(output, /event: error/);
  assert.doesNotMatch(output, /event: done/);
  assert.equal(
    f.conversations.executions.detail("ruoyu:student:a", id).status,
    "failed",
  );
  f.db.exec("DROP TRIGGER reject_answer");
  const calls = f.model.doStreamCalls.length;
  const retry = await f.request(`/executions/${id}/resume`, "POST", {});
  assert.match(await retry.text(), /event: done/);
  assert.equal(f.model.doStreamCalls.length, calls);
});

test("execution ownership, explicit stop and resume preserve completed history boundaries", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = fixture(t);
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
    f.conversations.detail("ruoyu:student:a", conversationId).messages,
    [],
  );
  assert.equal(f.conversations.list("ruoyu:student:a").length, 0);
  assert.equal(f.conversations.list("ruoyu:student:a", true).length, 1);
  f.hold(false);
  const resumed = await f.request(`/executions/${id}/resume`, "POST", {});
  assert.match(await resumed.text(), /event: done/);
  assert.equal(
    f.conversations.detail("ruoyu:student:a", conversationId).messages.length,
    2,
  );
});

test("a stopped execution cannot be resumed against a newer conversation revision", async (t) => {
  const f = fixture(t),
    response = await f.chat();
  const conversationId = response.headers.get("X-Conversation-Id")!;
  await response.text();
  const turn = f.conversations.begin("ruoyu:student:a", {
    conversationId,
    messages: [{ role: "user", content: "old" }],
  });
  const id = f.conversations.executions.start(
    "ruoyu:student:a",
    conversationId,
    { messages: [{ role: "user", content: "old" }] },
    turn.revision,
  );
  f.conversations.executions.fail(
    "ruoyu:student:a",
    id,
    "EXECUTION_INTERRUPTED",
  );
  turn.release();
  const newer = f.conversations.begin("ruoyu:student:a", {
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
  const f = fixture(t);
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
  const f = fixture(t);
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

test("stopping an older execution cannot replace the latest turn and resuming an older one advances its order", (t) => {
  const f = fixture(t),
    owner = "ruoyu:student:a";
  const first = f.conversations.begin(owner, {
    messages: [{ role: "user", content: "old" }],
  });
  const old = f.conversations.executions.start(
    owner,
    first.id,
    { messages: [{ role: "user", content: "old" }] },
    first.revision,
  );
  f.conversations.executions.fail(owner, old, "EXECUTION_INTERRUPTED");
  first.release();
  const next = f.conversations.begin(owner, {
    conversationId: first.id,
    messages: [{ role: "user", content: "next" }],
  });
  const newer = f.conversations.executions.start(
    owner,
    first.id,
    { messages: [{ role: "user", content: "next" }] },
    next.revision,
  );
  f.conversations.executions.fail(owner, newer, "GENERATION_FAILED");
  next.release();
  f.conversations.executions.start(
    owner,
    first.id,
    { messages: [{ role: "user", content: "old" }] },
    0,
    old,
  );
  assert.equal(f.conversations.executions.latest(owner, first.id)!.id, old);
  f.conversations.executions.fail(owner, old, "EXECUTION_INTERRUPTED");
  const final = f.conversations.begin(owner, {
    conversationId: first.id,
    messages: [{ role: "user", content: "final" }],
  });
  const completed = f.conversations.executions.start(
    owner,
    first.id,
    { messages: [{ role: "user", content: "final" }] },
    final.revision,
  );
  final.complete("final answer", () =>
    f.conversations.executions.complete(owner, completed, "final answer"),
  );
  final.release();
  f.conversations.executions.cancel(owner, old);
  assert.equal(
    f.conversations.executions.latest(owner, first.id)!.id,
    completed,
  );
});

test("a near-limit image history remains readable after adding the final answer", (t) => {
  const f = fixture(t),
    owner = "ruoyu:student:a";
  const initial = f.conversations.begin(owner, {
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
  const previous = f.conversations.detail(owner, initial.id).messages;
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
  const next = f.conversations.begin(owner, request);
  const id = f.conversations.executions.start(
    owner,
    initial.id,
    request,
    next.revision,
  );
  next.complete("x".repeat(100), () =>
    f.conversations.executions.complete(owner, id, "x".repeat(100)),
  );
  next.release();
  const detail = {
    ...f.conversations.detail(owner, initial.id),
    execution: f.conversations.executions.latest(owner, initial.id),
  };
  const bytes = Buffer.byteLength(JSON.stringify(detail));
  assert.ok(bytes > REQUEST_MAX_BYTES);
  assert.ok(bytes < REQUEST_MAX_BYTES * 2 + 65536);
  assert.equal(detail.messages[2].image, user.image);
});

test("oversized partial and complete answers fail before replacing the last valid checkpoint", (t) => {
  const f = fixture(t),
    owner = "ruoyu:student:a";
  const turn = f.conversations.begin(owner, {
    messages: [{ role: "user", content: "x" }],
  });
  const id = f.conversations.executions.start(
    owner,
    turn.id,
    { messages: [{ role: "user", content: "x" }] },
    turn.revision,
  );
  f.conversations.executions.progress(owner, id, "valid partial");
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
    f.conversations.executions.detail(owner, id).answer,
    "valid partial",
  );
  assert.throws(() => turn.complete("x".repeat(REQUEST_MAX_BYTES)), /保存上限/);
  assert.deepEqual(f.conversations.detail(owner, turn.id).messages, []);
  turn.release();
});
