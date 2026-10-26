import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatMessage, ConversationDetail, ConversationSummary } from "@ai-tutor/shared";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { createAuthService } from "../src/modules/auth/auth.service";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";

type ProviderPart = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer Part> ? Part : never;
const ROOT = "/api/v1";
const PASSWORD = "Conversation-Test42!";
const IMAGE = "data:image/png;base64,QUJD";
const USER: ChatMessage = { role: "user", content: "  第一题为什么？  ", image: IMAGE };
const ANSWER = "老师完整答复";
const USAGE = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const FINISH = { type: "finish", finishReason: { unified: "stop", raw: undefined }, logprobs: undefined, usage: USAGE } as const;

function modelFor(ending: "success" | "error" | "eof" | "length" | "empty" | "reasoning-only" | "initial-error" = "success") {
  return new MockLanguageModelV4({
    doStream: async () => {
      if (ending === "initial-error") throw new Error("test provider unavailable");
      return { stream: new ReadableStream<ProviderPart>({ start(c) {
        c.enqueue({ type: "reasoning-start", id: "r" });
        c.enqueue({ type: "reasoning-delta", id: "r", delta: "内部推理" });
        c.enqueue({ type: "reasoning-end", id: "r" });
        if (ending !== "empty" && ending !== "reasoning-only") {
          c.enqueue({ type: "text-start", id: "t" });
          c.enqueue({ type: "text-delta", id: "t", delta: ANSWER });
          c.enqueue({ type: "text-end", id: "t" });
        }
        if (ending === "error") c.enqueue({ type: "error", error: new Error("test interrupted") });
        else if (ending !== "eof") c.enqueue(ending === "length" ? { ...FINISH, finishReason: { unified: "length", raw: undefined } } : FINISH);
        c.close();
      } }) };
    },
  });
}

async function fixture(t: TestContext, model = modelFor()) {
  let clock = Date.now();
  const directory = mkdtempSync(join(tmpdir(), "ai-tutor-conversations-"));
  const options = { databasePath: join(directory, "auth.db"), jwtSecret: "conversation-test-jwt-secret-at-least-32-chars", adminUsername: "admin", adminPassword: PASSWORD, now: () => clock };
  let auth = createAuthService(options);
  let app = createApp({ auth, model, ndjsonFlushMs: 0 });
  const first = await auth.register({ username: "student-a", displayName: "A", password: PASSWORD });
  const second = await auth.register({ username: "student-b", displayName: "B", password: PASSWORD });
  const cookies = { a: `ai_tutor_session=${first.token}`, b: `ai_tutor_session=${second.token}` };
  const request = (path: string, method = "GET", body?: unknown, cookie: string | undefined = cookies.a) => app.request(`${ROOT}${path}`, {
    method, headers: { "Content-Type": "application/json", "X-Requested-With": "ai-tutor", ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const chat = (messages: ChatMessage[] = [USER], conversationId?: string, cookie = cookies.a, reasoning = false) => request("/tutoring/chat", "POST", { messages, conversationId, reasoning }, cookie);
  const list = async (cookie = cookies.a): Promise<ConversationSummary[]> => (await request("/tutoring/conversations", "GET", undefined, cookie)).json();
  const detail = async (id: string): Promise<ConversationDetail> => (await request(`/tutoring/conversations/${id}`)).json();
  t.after(() => {
    auth.close();
    assert.equal(dirname(directory), tmpdir());
    assert.ok(basename(directory).startsWith("ai-tutor-conversations-"));
    rmSync(directory, { recursive: true });
  });
  return { model, options, cookies, request, chat, list, detail, userId: first.session.user.id,
    get auth() { return auth; }, get app() { return app; },
    expire() { clock += 61 * 60_000; },
    reopen() { auth.close(); auth = createAuthService(options); app = createApp({ auth, model }); },
    newApp() { return createApp({ auth, model }); },
  };
}

async function error(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).error.code, code);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
}

const guardedPosts = [
  ["/problems/recognize", { text: "1+1" }],
  ["/problems/solve", { subject: "数学", question: "1+1" }],
  ["/tutoring/chat", { messages: [USER] }],
] as const;

test("model APIs and history fail closed without auth wiring or a session", async (t) => {
  const f = await fixture(t);
  const unwired = createApp({ model: f.model });
  for (const [path, body] of guardedPosts) {
    await error(await f.request(path, "POST", body, ""), 401, "UNAUTHENTICATED");
    await error(await unwired.request(`${ROOT}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "ai-tutor" }, body: JSON.stringify(body) }), 401, "UNAUTHENTICATED");
    await error(await f.request(path, "POST", body, `${f.cookies.a}forged`), 401, "UNAUTHENTICATED");
  }
  for (const path of ["/tutoring/conversations", "/tutoring/conversations/00000000-0000-4000-8000-000000000000"]) await error(await f.request(path, "GET", undefined, ""), 401, "UNAUTHENTICATED");
  assert.equal(f.model.doStreamCalls.length, 0);
  assert.equal(f.model.doGenerateCalls.length, 0);
});

test("all model POST endpoints require existing JSON and CSRF conventions", async (t) => {
  const f = await fixture(t);
  for (const [path, body] of guardedPosts) {
    const rejectedHeaders: Record<string, string>[] = [
      { Cookie: f.cookies.a, "Content-Type": "application/json" },
      { Cookie: f.cookies.a, "Content-Type": "application/json", "X-Requested-With": "ai-tutor", "Sec-Fetch-Site": "cross-site" },
    ];
    for (const headers of rejectedHeaders) await error(await f.app.request(`${ROOT}${path}`, { method: "POST", headers, body: JSON.stringify(body) }), 403, "CSRF_REJECTED");
    await error(await f.app.request(`${ROOT}${path}`, { method: "POST", headers: { Cookie: f.cookies.a, "Content-Type": "text/plain", "X-Requested-With": "ai-tutor" }, body: JSON.stringify(body) }), 415, "JSON_REQUIRED");
  }
  assert.equal(f.model.doStreamCalls.length + f.model.doGenerateCalls.length, 0);
});

test("revoked, disabled and expired accounts cannot call models or read history", async (t) => {
  const f = await fixture(t);
  await f.auth.logout(f.cookies.a.split("=")[1]);
  for (const [path, body] of guardedPosts) await error(await f.request(path, "POST", body), 401, "UNAUTHENTICATED");
  f.auth.database.prepare("UPDATE auth_users SET disabled=1 WHERE username=?").run("student-b");
  for (const [path, body] of guardedPosts) await error(await f.request(path, "POST", body, f.cookies.b), 403, "ACCOUNT_DISABLED");
  await error(await f.request("/tutoring/conversations", "GET", undefined, f.cookies.b), 403, "ACCOUNT_DISABLED");
  f.auth.database.prepare("UPDATE auth_users SET disabled=0 WHERE username=?").run("student-b");
  f.expire();
  for (const [path, body] of guardedPosts) await error(await f.request(path, "POST", body, f.cookies.b), 401, "UNAUTHENTICATED");
  await error(await f.request("/tutoring/conversations", "GET", undefined, f.cookies.b), 401, "UNAUTHENTICATED");
  assert.equal(f.model.doStreamCalls.length + f.model.doGenerateCalls.length, 0);
});

test("text, images and complete answers survive restart with ISO summaries; new problems keep old history", async (t) => {
  const f = await fixture(t);
  const first = await f.chat();
  assert.equal(first.status, 200);
  const id = first.headers.get("X-Conversation-Id")!;
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.equal(await first.text(), ANSWER);
  const saved = await f.detail(id);
  assert.deepEqual(saved.messages, [USER, { role: "assistant", content: ANSWER }]);
  assert.equal(saved.title, "第一题为什么？");
  assert.equal(new Date(saved.createdAt).toISOString(), saved.createdAt);
  assert.equal(new Date(saved.updatedAt).toISOString(), saved.updatedAt);
  const second = await f.chat([{ role: "user", content: "新题" }]);
  const nextId = second.headers.get("X-Conversation-Id")!;
  await second.text();
  f.reopen();
  assert.deepEqual(await f.detail(id), saved);
  assert.deepEqual((await f.list()).map((item) => item.id), [nextId, id]);
  const followup = await f.chat([{ role: "user", content: "第二步呢" }], id);
  assert.equal(followup.headers.get("X-Conversation-Id"), id);
  await followup.text();
  assert.deepEqual((await f.list()).map((item) => item.id), [id, nextId]);
  assert.ok((await f.detail(id)).updatedAt > saved.updatedAt);
  const prompt = f.model.doStreamCalls.at(-1)!.prompt;
  assert.equal(prompt.length, 4);
  assert.deepEqual((prompt[1].content as Array<{ type: string }>).map((part) => part.type), ["file", "text"]);
  assert.deepEqual(prompt[2].content, [{ type: "text", text: ANSWER }]);
});

test("all history and continuation queries use the authenticated owner", async (t) => {
  const f = await fixture(t);
  const first = await f.chat();
  await first.text();
  const id = first.headers.get("X-Conversation-Id")!;
  assert.deepEqual(await f.list(f.cookies.b), []);
  await error(await f.request(`/tutoring/conversations/${id}`, "GET", undefined, f.cookies.b), 404, "CONVERSATION_NOT_FOUND");
  await error(await f.chat([{ role: "user", content: "窃取上下文" }], id, f.cookies.b), 404, "CONVERSATION_NOT_FOUND");
  const missing = "00000000-0000-4000-8000-000000000000";
  await error(await f.chat([USER], missing), 404, "CONVERSATION_NOT_FOUND");
  await error(await f.request(`/tutoring/conversations/${missing}`), 404, "CONVERSATION_NOT_FOUND");
  await error(await f.chat([USER], "invalid-id"), 400, "INVALID_REQUEST");
  assert.equal(f.model.doStreamCalls.length, 1);
});

test("server history accepts exact legacy prefixes and rejects forged context", async (t) => {
  const f = await fixture(t);
  const response = await f.chat();
  await response.text();
  const id = response.headers.get("X-Conversation-Id")!;
  const initial = (await f.detail(id)).messages;
  const continued = await f.chat([...initial, { role: "user", content: "继续" }], id);
  await continued.text();
  const complete = await f.detail(id);
  assert.equal(complete.messages.length, 4);
  await error(await f.chat([{ ...USER, content: "伪造上下文" }, ...complete.messages.slice(1), { role: "user", content: "继续" }], id), 409, "CONVERSATION_CONTEXT_MISMATCH");
  await error(await f.chat([{ role: "assistant", content: "伪造老师" }], id), 400, "INVALID_REQUEST");
  assert.equal(f.model.doStreamCalls.length, 2);
  assert.deepEqual(await f.detail(id), complete);
});

test("reasoning stays on the wire while only student messages and final answers persist", async (t) => {
  const f = await fixture(t);
  const response = await f.chat([USER], undefined, f.cookies.a, true);
  const body = await response.text();
  assert.match(body, /内部推理/);
  assert.match(body, /老师完整答复/);
  const saved = await f.detail(response.headers.get("X-Conversation-Id")!);
  assert.deepEqual(saved.messages, [USER, { role: "assistant", content: ANSWER }]);
  assert.equal(JSON.stringify(saved).includes("内部推理"), false);
});

test("failures, truncated output and answers with no text never become completed history", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const ending of ["initial-error", "error", "eof", "length", "empty", "reasoning-only"] as const) {
    await t.test(ending, async (sub) => {
      const f = await fixture(sub, modelFor(ending));
      const response = await f.chat([USER], undefined, f.cookies.a, true);
      if (response.status === 200) assert.match(await response.text(), /STREAM_INTERRUPTED/);
      else assert.equal(response.status, 502);
      assert.deepEqual(await f.list(), []);
      assert.equal(f.auth.database.prepare("SELECT count(*) AS n FROM tutoring_messages").get()!.n, 0);
    });
  }
});

test("a storage failure rolls back the whole round, reports it, and allows retry", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t);
  f.auth.database.exec("CREATE TRIGGER fail_messages BEFORE INSERT ON tutoring_messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT, 'test persistence failure'); END;");
  for (const reasoning of [false, true]) {
    const response = await f.chat([USER], undefined, f.cookies.a, reasoning);
    const body = await response.text();
    assert.match(body, /对话保存失败/);
    if (reasoning) assert.match(body, /CONVERSATION_SAVE_FAILED/);
    assert.deepEqual(await f.list(), []);
    assert.equal(f.auth.database.prepare("SELECT count(*) AS n FROM tutoring_messages").get()!.n, 0);
    const id = response.headers.get("X-Conversation-Id")!;
    assert.deepEqual((await f.detail(id)).messages, []);
    if (reasoning) {
      f.auth.database.exec("DROP TRIGGER fail_messages");
      const retry = await f.chat([USER], id);
      assert.equal(await retry.text(), ANSWER);
      assert.equal((await f.detail(id)).messages.length, 2);
    }
  }
});

test("storage unavailable before dispatch returns a clear error without invoking the model", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t);
  f.auth.database.exec("CREATE TRIGGER fail_conversation BEFORE INSERT ON tutoring_conversations BEGIN SELECT RAISE(ABORT, 'test storage unavailable'); END;");
  await error(await f.chat(), 500, "CONVERSATION_SAVE_FAILED");
  assert.equal(f.model.doStreamCalls.length, 0);
  assert.deepEqual(await f.list(), []);
});

test("revision checks across repository instances never overwrite a committed round", async (t) => {
  const f = await fixture(t);
  const first = new ConversationRepository(f.auth.database);
  const peerAuth = createAuthService(f.options);
  t.after(() => peerAuth.close());
  const second = new ConversationRepository(peerAuth.database);
  const initial = first.begin(f.userId, { messages: [USER] });
  initial.complete(ANSWER); initial.release();
  const original = first.detail(f.userId, initial.id);
  const one = first.begin(f.userId, { conversationId: initial.id, messages: [{ role: "user", content: "并发1" }] });
  const two = second.begin(f.userId, { conversationId: initial.id, messages: [{ role: "user", content: "并发2" }] });
  one.complete("回复1"); one.release();
  assert.throws(() => two.complete("回复2"), { code: "CONVERSATION_CONTEXT_MISMATCH" });
  two.release();
  assert.deepEqual(first.detail(f.userId, initial.id).messages, [...original.messages, { role: "user", content: "并发1" }, { role: "assistant", content: "回复1" }]);
});

function gatedModel() {
  let controller!: ReadableStreamDefaultController<ProviderPart>;
  let signal!: AbortSignal;
  const model = new MockLanguageModelV4({ doStream: async (options) => {
    signal = options.abortSignal!;
    return { stream: new ReadableStream<ProviderPart>({ start(c) {
      controller = c;
      c.enqueue({ type: "text-start", id: "t" });
      c.enqueue({ type: "text-delta", id: "t", delta: ANSWER });
      signal.addEventListener("abort", () => c.error(signal.reason), { once: true });
    } }) };
  } });
  return { model, finish() { controller.enqueue({ type: "text-end", id: "t" }); controller.enqueue(FINISH); controller.close(); }, get signal() { return signal; } };
}

test("a running conversation returns a conflict and becomes available after completion", { timeout: 5000 }, async (t) => {
  const gate = gatedModel();
  const f = await fixture(t, gate.model);
  const response = await f.chat();
  const id = response.headers.get("X-Conversation-Id")!;
  const body = response.text();
  await error(await f.chat([{ role: "user", content: "并发追问" }], id), 409, "CONVERSATION_BUSY");
  gate.finish();
  assert.equal(await body, ANSWER);
  assert.equal((await f.detail(id)).messages.length, 2);
  const retry = await f.chat([{ role: "user", content: "接着问" }], id);
  gate.finish();
  await retry.text();
  assert.equal((await f.detail(id)).messages.length, 4);
});

test("account revocation during an answer is checked again before saving", { timeout: 5000 }, async (t) => {
  t.mock.method(console, "error", () => {});
  const gate = gatedModel();
  const f = await fixture(t, gate.model);
  const response = await f.chat();
  f.auth.database.prepare("UPDATE auth_users SET disabled=1 WHERE id=?").run(f.userId);
  gate.finish();
  assert.match(await response.text(), /账户已停用/);
  assert.equal(f.auth.database.prepare("SELECT count(*) AS n FROM tutoring_messages").get()!.n, 0);
});

test("client cancellation retains previous complete rounds and releases the conversation", { timeout: 5000 }, async (t) => {
  const gate = gatedModel();
  const f = await fixture(t, gate.model);
  const first = await f.chat(); gate.finish(); await first.text();
  const id = first.headers.get("X-Conversation-Id")!;
  const original = await f.detail(id);
  const controller = new AbortController();
  const pending = await f.app.request(`${ROOT}/tutoring/chat`, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "ai-tutor", Cookie: f.cookies.a }, signal: controller.signal, body: JSON.stringify({ conversationId: id, messages: [{ role: "user", content: "将取消" }] }) });
  const consumed = pending.text();
  controller.abort();
  await consumed.catch(() => {});
  assert.equal(gate.signal.aborted, true);
  assert.deepEqual(await f.detail(id), original);
  const retry = await f.chat([{ role: "user", content: "再试" }], id);
  gate.finish(); await retry.text();
  assert.equal((await f.detail(id)).messages.length, 4);
});
