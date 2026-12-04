import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { openAgentDatabase } from "../src/infra/db/agent.database";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { TutoringAdmission } from "../src/modules/tutoring/admission";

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

function fixture(t: TestContext, maxConcurrent = 10) {
  const db = openAgentDatabase(":memory:");
  const conversations = new ConversationRepository(db);
  t.after(async () => {
    await conversations.executions.shutdown();
    db.close();
  });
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
  const executionCount = () =>
    Number(db.prepare("SELECT COUNT(*) AS n FROM agent_executions").get()!.n);
  const conversationCount = () =>
    Number(
      db.prepare("SELECT COUNT(*) AS n FROM agent_conversations").get()!.n,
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
  const f = fixture(t);
  const first = await f.running("student-a");
  const executions = f.executionCount(),
    conversations = f.conversationCount();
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
  assert.equal(f.executionCount(), executions);
  assert.equal(f.conversationCount(), conversations);

  // Another student is unaffected by student-a's slot.
  assert.match(await (await f.chat("student-b")).text(), /event: done/);

  f.finishOldest();
  assert.match(await first.drain(), /event: done/);
  assert.equal(f.admission.active, 0);
  assert.match(await (await f.chat("student-a")).text(), /event: done/);
});

test("a disconnected admitted turn keeps the owner's slot until it finishes", async (t) => {
  const f = fixture(t);
  const first = await f.running("student-a");
  await first.reader.cancel();
  await tick();
  f.setMode("answer");
  assert.equal((await f.chat("student-a")).status, 409);
  f.finishOldest();
  await tick();
  assert.equal(
    f.conversations.executions.detail("student-a", first.executionId!).status,
    "completed",
  );
  assert.equal(f.admission.active, 0);
  assert.equal((await f.chat("student-a")).status, 200);
});

test("explicit stop releases the owner's slot and resume shares the same slot", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = fixture(t);
  const first = await f.running("student-a");
  const stopped = await f.request(
    `/executions/${first.executionId}/stop`,
    "POST",
    {},
  );
  assert.equal((await stopped.json()).status, "cancelled");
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
  const f = fixture(t, 2);
  const a = await f.running("student-a");
  await f.running("student-b");
  const executions = f.executionCount(),
    conversations = f.conversationCount();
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
  assert.equal(f.executionCount(), executions);
  assert.equal(f.conversationCount(), conversations);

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
  const f = fixture(t, 1);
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

test("the owner's slot is released once the answer is committed, before post-answer memory work", async (t) => {
  const db = openAgentDatabase(":memory:");
  const conversations = new ConversationRepository(db);
  t.after(async () => {
    await conversations.executions.shutdown();
    db.close();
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
  releaseMemory();
  assert.match(await firstText, /event: done/);
  assert.match(await second.text(), /event: done/);
});

test("ticket release is idempotent and only frees its own owner slot", () => {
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
