import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { TutoringAdmission } from "../src/modules/tutoring/admission";
import { testDatabase, testRepository } from "./support/database";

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
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

type Mode = "answer" | "hold" | "fail";

async function fixture(t: TestContext, maxConcurrent = 10) {
  const { db, conversations } = await testRepository(t);
  const admission = new TutoringAdmission(maxConcurrent);
  let mode: Mode = "answer";
  const finishers: (() => void)[] = [];
  const model = new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => {
      if (mode === "fail") throw new Error("synthetic provider failure");
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "a" });
            controller.enqueue({ type: "text-delta", id: "a", delta: "解答" });
            const finish = () => {
              controller.enqueue({ type: "text-end", id: "a" });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: undefined },
                usage,
              });
              controller.close();
            };
            if (mode !== "hold") return finish();
            finishers.push(finish);
            abortSignal?.addEventListener(
              "abort",
              () => {
                finishers.splice(finishers.indexOf(finish) >>> 0, 1);
                controller.error(abortSignal.reason);
              },
              { once: true },
            );
          },
        }),
      };
    },
  });
  const app = createApp({
    model,
    conversations,
    tutoringAdmission: admission,
    streamEventFlushMs: 0,
  });
  const request = (
    path: string,
    method = "GET",
    body?: unknown,
    owner: string | null = "student-a",
    headers: Record<string, string> = {},
  ) =>
    app.request(base + path, {
      method,
      headers: {
        ...(owner === null ? {} : { "X-Agent-Owner": owner }),
        Accept: "text/event-stream",
        "Content-Type": "application/json",
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const chat = (
    owner: string | null,
    extra: Record<string, unknown> = {},
    headers?: Record<string, string>,
  ) =>
    request(
      "/chat",
      "POST",
      { messages: [{ role: "user", content: "问题" }], ...extra },
      owner,
      headers,
    );
  /** Start a held turn and wait until its first output, so it is admitted and running. */
  const running = async (owner: string | null) => {
    mode = "hold";
    const response = await chat(owner);
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    await reader.read();
    return {
      response,
      reader,
      conversationId: response.headers.get("X-Conversation-Id"),
      executionId: response.headers.get("X-Execution-Id"),
      drain: async () => {
        let text = "";
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return text;
          text += decoder.decode(value, { stream: true });
        }
      },
    };
  };
  const executionCount = async () =>
    Number(
      (await db.one<any>("SELECT COUNT(*) AS n FROM agent_executions"))!.n,
    );
  const conversationCount = async () =>
    Number(
      (await db.one<any>("SELECT COUNT(*) AS n FROM agent_conversations"))!.n,
    );
  return {
    db,
    admission,
    conversations,
    request,
    chat,
    running,
    executionCount,
    conversationCount,
    setMode: (value: Mode) => {
      mode = value;
    },
    finishOldest: () => finishers.shift()!(),
  };
}

test("one owner cannot run a second turn in another conversation until the first is committed", async (t) => {
  const f = await fixture(t);
  const first = await f.running("student-a");
  const executions = await f.executionCount(),
    conversations = await f.conversationCount();
  f.setMode("answer");
  const rejected = await f.chat("student-a");
  assert.equal(rejected.status, 409);
  const body = await rejected.json();
  assert.equal(body.error.code, "STUDENT_TURN_ACTIVE");
  assert.deepEqual(body.error.activeTurn, {
    conversationId: first.conversationId,
    executionId: first.executionId,
  });
  assert.equal(rejected.headers.get("X-Execution-Id"), null);
  assert.equal(await f.executionCount(), executions);
  assert.equal(await f.conversationCount(), conversations);

  // Another student is unaffected by student-a's slot.
  assert.match(await (await f.chat("student-b")).text(), /event: done/);

  f.finishOldest();
  assert.match(await first.drain(), /event: done/);
  assert.equal(f.admission.active, 0);
  assert.match(await (await f.chat("student-a")).text(), /event: done/);
});

test("a disconnected admitted turn keeps the owner's slot until it finishes", async (t) => {
  const f = await fixture(t);
  const first = await f.running("student-a");
  await first.reader.cancel();
  await tick();
  f.setMode("answer");
  assert.equal((await f.chat("student-a")).status, 409);
  f.finishOldest();
  await tick();
  assert.equal(
    (await f.conversations.executions.detail("student-a", first.executionId!))
      .status,
    "completed",
  );
  assert.equal(f.admission.active, 0);
  assert.equal((await f.chat("student-a")).status, 200);
});

test("explicit stop releases the owner's slot and resume shares the same slot", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t);
  const first = await f.running("student-a");
  const stopped = await f.request(
    `/executions/${first.executionId}/stop`,
    "POST",
    {},
  );
  assert.equal((await stopped.json()).status, "cancelled");
  // The next question is admitted at once, before the stopped stream finishes cleanup.
  f.setMode("answer");
  const next = await f.chat("student-a");
  assert.equal(next.status, 200);
  await next.text();
  await first.drain().catch(() => "");
  await tick();
  assert.equal(f.admission.active, 0);

  // A second turn holds the slot, so resuming the stopped one must wait.
  const second = await f.running("student-a");
  const resume = await f.request(
    `/executions/${first.executionId}/resume`,
    "POST",
    {},
  );
  assert.equal(resume.status, 409);
  assert.equal((await resume.json()).error.code, "STUDENT_TURN_ACTIVE");
  f.finishOldest();
  assert.match(await second.drain(), /event: done/);
});

test("total concurrency rejects with Retry-After before creating any record, and the client id stays reusable", async (t) => {
  const f = await fixture(t, 2);
  const a = await f.running("student-a");
  await f.running("student-b");
  const executions = await f.executionCount(),
    conversations = await f.conversationCount();
  const clientId = crypto.randomUUID();
  f.setMode("answer");
  const busy = await f.chat(
    "student-c",
    {},
    { "X-Client-Execution-Id": clientId },
  );
  assert.equal(busy.status, 429);
  assert.equal(busy.headers.get("Retry-After"), "5");
  const body = await busy.json();
  assert.equal(body.error.code, "TUTORING_BUSY");
  assert.equal(body.error.retryAfterSeconds, 5);
  assert.equal(await f.executionCount(), executions);
  assert.equal(await f.conversationCount(), conversations);

  // Stateless callers count against the total but have no owner slot.
  assert.equal((await f.chat(null)).status, 429);

  f.finishOldest();
  assert.match(await a.drain(), /event: done/);
  const retried = await f.chat(
    "student-c",
    {},
    {
      "X-Client-Execution-Id": clientId,
    },
  );
  assert.equal(retried.status, 200);
  assert.equal(retried.headers.get("X-Execution-Id"), clientId);
  assert.match(await retried.text(), /event: done/);
});

test("failures before admission completes release the slot without leaking", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t, 1);
  // Context mismatch is rejected after the slot is reserved.
  const seed = await f.chat("student-a");
  const conversationId = seed.headers.get("X-Conversation-Id")!;
  await seed.text();
  const mismatch = await f.chat("student-a", {
    conversationId,
    messages: [
      { role: "user", content: "不同的历史" },
      { role: "assistant", content: "x" },
      { role: "user", content: "继续" },
    ],
  });
  assert.equal(mismatch.status, 409);
  assert.equal(
    (await mismatch.json()).error.code,
    "CONVERSATION_CONTEXT_MISMATCH",
  );
  assert.equal(f.admission.active, 0);

  // Provider failure before the first output.
  f.setMode("fail");
  const failed = await f.chat("student-a");
  assert.ok(failed.status >= 500);
  await failed.text();
  assert.equal(f.admission.active, 0);

  // Stateless turns release too.
  f.setMode("answer");
  assert.match(await (await f.chat(null)).text(), /解答/);
  assert.equal(f.admission.active, 0);
  assert.equal((await f.chat("student-b")).status, 200);
});

test("the owner's slot is released once the answer is committed, and a quick follow-up still learns after the earlier pass", async (t) => {
  const db = await testDatabase(t);
  const conversations = await new ConversationRepository(db).init();
  db.onClose(() => conversations.executions.shutdown());
  t.after(async () => {
    await conversations.executions.shutdown();
    await db.close();
  });
  const admission = new TutoringAdmission(10);
  let releaseMemory!: () => void;
  const memoryGate = new Promise<void>((resolve) => {
    releaseMemory = resolve;
  });
  let streamed = false,
    learning = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "a" });
          controller.enqueue({ type: "text-delta", id: "a", delta: "解答" });
          controller.enqueue({ type: "text-end", id: "a" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage,
          });
          controller.close();
          streamed = true;
        },
      }),
    }),
    // Memory selection precedes the answer; hold only the post-answer learning call.
    doGenerate: async () => {
      if (streamed) {
        learning++;
        await memoryGate;
      }
      const plan = streamed
        ? [
            {
              action: "add",
              content: "喜欢分步讲解",
              kind: "fact",
              sourceQuote: "问题",
            },
          ]
        : [];
      return {
        content: [{ type: "text", text: JSON.stringify(plan) }],
        finishReason: { unified: "stop", raw: undefined },
        usage,
        warnings: [],
      };
    },
  });
  const app = createApp({
    model,
    conversations,
    tutoringAdmission: admission,
    streamEventFlushMs: 0,
  });
  const chat = (conversationId?: string) =>
    app.request(base + "/chat", {
      method: "POST",
      headers: {
        "X-Agent-Owner": "student-a",
        Accept: "text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...(conversationId ? { conversationId } : {}),
        messages: [{ role: "user", content: "问题" }],
      }),
    });
  const first = await chat();
  const firstText = first.text();
  while (!learning) await tick();
  // The answer is committed and memory learning is still running.
  assert.equal(admission.active, 0);
  // A follow-up in the same conversation is not blocked by the conversation lock either.
  const second = await chat(first.headers.get("X-Conversation-Id")!);
  assert.equal(second.status, 200);
  const secondText = second.text();
  releaseMemory();
  assert.match(await firstText, /"memoryStatus":"updated"/);
  // The follow-up learns after the earlier pass instead of failing on its stale snapshot.
  assert.match(await secondText, /"memoryStatus":"unchanged"/);
  assert.equal((await conversations.memories.list("student-a")).length, 1);
});

test("ticket release is idempotent and only frees its own owner slot", async (t) => {
  const admission = new TutoringAdmission(2);
  const a = admission.admit("a");
  a.release();
  a.release();
  assert.equal(admission.active, 0);
  const again = admission.admit("a");
  a.release();
  assert.equal(admission.active, 1);
  assert.throws(() => admission.admit("a"), { code: "STUDENT_TURN_ACTIVE" });
  again.release();
  assert.throws(() => new TutoringAdmission(0));
});

test("a committed turn's late cleanup does not unlock a follow-up turn in the same conversation", async (t) => {
  const db = await testDatabase(t);
  const repository = await new ConversationRepository(db).init();
  db.onClose(() => repository.executions.shutdown());
  const first = await repository.begin("student-a", {
    messages: [{ role: "user", content: "问题" }],
  });
  await first.complete("解答");
  first.release();
  const followUp = await repository.begin("student-a", {
    conversationId: first.id,
    messages: [{ role: "user", content: "继续" }],
  });
  // The earlier turn's final cleanup runs after the follow-up has taken the lock.
  first.release();
  await assert.rejects(
    async () =>
      await repository.begin("student-a", {
        conversationId: first.id,
        messages: [{ role: "user", content: "再问" }],
      }),
    { code: "CONVERSATION_BUSY" },
  );
  followUp.release();
});

test("capacity rejections do not consume the caller's per-minute model budget", async (t) => {
  const db = await testDatabase(t);
  const conversations = await new ConversationRepository(db).init();
  db.onClose(() => conversations.executions.shutdown());
  t.after(async () => {
    await conversations.executions.shutdown();
    await db.close();
  });
  let finish!: () => void;
  let hold = true;
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "a" });
          controller.enqueue({ type: "text-delta", id: "a", delta: "解答" });
          const end = () => {
            controller.enqueue({ type: "text-end", id: "a" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: undefined },
              usage,
            });
            controller.close();
          };
          if (hold) finish = end;
          else end();
        },
      }),
    }),
  });
  const app = createApp({
    model,
    conversations,
    tutoringAdmission: new TutoringAdmission(1),
    rateLimit: { requestsPerMinute: 3, trustProxy: false },
    streamEventFlushMs: 0,
  });
  const chat = (owner: string) =>
    app.request(base + "/chat", {
      method: "POST",
      headers: {
        "X-Agent-Owner": owner,
        Accept: "text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ messages: [{ role: "user", content: "问题" }] }),
    });
  const first = await chat("student-a");
  const reader = first.body!.getReader();
  await reader.read();
  // Busy retries are refunded; a per-owner rejection is not retried and stays counted.
  for (let i = 0; i < 4; i++)
    assert.equal((await chat("student-b")).status, 429);
  assert.equal((await chat("student-a")).status, 409);
  hold = false;
  finish();
  while (!(await reader.read()).done);
  const other = await chat("student-c");
  assert.equal(other.status, 200);
  await other.text();
  const limited = await chat("student-d");
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, "RATE_LIMITED");
});

test("a stalled stateless turn releases the shared slot at the execution deadline", async (t) => {
  const db = await testDatabase(t);
  const admission = new TutoringAdmission(1);
  const model = new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "a" });
          controller.enqueue({ type: "text-delta", id: "a", delta: "解答" });
          abortSignal?.addEventListener(
            "abort",
            () => controller.error(abortSignal.reason),
            { once: true },
          );
        },
      }),
    }),
  });
  const app = createApp({
    model,
    conversations: await new ConversationRepository(db).init(),
    tutoringAdmission: admission,
    streamEventFlushMs: 0,
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const response = await app.request(base + "/chat", {
    method: "POST",
    headers: {
      Accept: "text/event-stream",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ messages: [{ role: "user", content: "问题" }] }),
  });
  const reader = response.body!.getReader();
  await reader.read();
  assert.equal(admission.active, 1);
  t.mock.timers.tick(5 * 60_000);
  let text = "";
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  t.mock.timers.reset();
  assert.equal(admission.active, 0);
  // The truncated answer is not mistaken for a complete one.
  assert.match(text, /EXECUTION_TIMEOUT/);
});

test("a deadline that fires after the answer is saved does not report a timeout", async (t) => {
  const db = await testDatabase(t);
  const conversations = await new ConversationRepository(db).init();
  db.onClose(() => conversations.executions.shutdown());
  t.after(async () => {
    await conversations.executions.shutdown();
    await db.close();
  });
  let streamed = false,
    learning = false;
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "a" });
          controller.enqueue({ type: "text-delta", id: "a", delta: "解答" });
          controller.enqueue({ type: "text-end", id: "a" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage,
          });
          controller.close();
          streamed = true;
        },
      }),
    }),
    // Learning waits until the deadline aborts it.
    doGenerate: async ({ abortSignal }) => {
      if (streamed) {
        learning = true;
        await new Promise((_, reject) =>
          abortSignal!.addEventListener("abort", () =>
            reject(abortSignal!.reason),
          ),
        );
      }
      return {
        content: [{ type: "text", text: "[]" }],
        finishReason: { unified: "stop", raw: undefined },
        usage,
        warnings: [],
      };
    },
  });
  const app = createApp({
    model,
    conversations,
    tutoringAdmission: new TutoringAdmission(10),
    streamEventFlushMs: 0,
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const response = await app.request(base + "/chat", {
    method: "POST",
    headers: {
      "X-Agent-Owner": "student-a",
      Accept: "text/event-stream",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ messages: [{ role: "user", content: "问题" }] }),
  });
  const id = response.headers.get("X-Execution-Id")!;
  const text = response.text();
  while (!learning) await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5 * 60_000);
  const output = await text;
  t.mock.timers.reset();
  assert.doesNotMatch(output, /EXECUTION_TIMEOUT/);
  // The saved answer still ends with done, so the caller does not treat it as interrupted.
  assert.match(output, /event: done\ndata: .*"memoryStatus":"unavailable"/);
  assert.equal(
    (await conversations.executions.detail("student-a", id)).status,
    "completed",
  );
});
