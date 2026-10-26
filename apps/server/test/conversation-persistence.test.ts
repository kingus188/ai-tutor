import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { AuthSession, ConversationDetail } from "@ai-tutor/shared";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { createAuthService } from "../src/modules/auth/auth.service";

const CHAT = "/api/v1/tutoring/chat";
const HISTORY = "/api/v1/tutoring/conversations";
const JSON_HEADERS = { "Content-Type": "application/json", "X-Requested-With": "ai-tutor" };
const PASSWORD = "Fixture-Password42!";
const IMAGE = "data:image/png;base64,iVBORw0KGgo=";
const ANSWER = "先移项，再求得 x=2。";
const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const FINISH = { type: "finish", finishReason: { unified: "stop", raw: undefined }, logprobs: undefined, usage: USAGE } as const;
type Part =
  | { type: "text-start" | "text-end"; id: string }
  | { type: "text-delta"; id: string; delta: string }
  | typeof FINISH;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

async function bounded<T>(promise: T | PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Conversation operation did not settle")), 3000); }),
    ]);
  } finally { clearTimeout(timer); }
}

// Explicit provider gates make failed and cancelled continuation turns deterministic.
function streamGate() {
  let controller!: ReadableStreamDefaultController<Part>;
  let signal!: AbortSignal;
  let ended = false;
  const released = deferred();
  function release() {
    if (ended) return false;
    ended = true;
    signal.removeEventListener("abort", onAbort);
    released.resolve();
    return true;
  }
  function onAbort() { if (release()) controller.error(signal.reason); }
  return {
    released,
    open(abortSignal: AbortSignal | undefined) {
      assert.ok(abortSignal);
      signal = abortSignal;
      const stream = new ReadableStream<Part>({
        start(c) {
          controller = c;
          c.enqueue({ type: "text-start", id: "t" });
          c.enqueue({ type: "text-delta", id: "t", delta: "尚未完成" });
        },
        cancel() { release(); },
      });
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      return { stream };
    },
    fail() { if (release()) controller.error(new Error("synthetic provider failure")); },
    truncate() { if (release()) controller.close(); },
  };
}

async function fixture(t: TestContext) {
  const queued: Array<ReturnType<typeof streamGate> | Error> = [];
  const model = new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => {
      const next = queued.shift();
      if (next instanceof Error) throw next;
      if (next) return next.open(abortSignal);
      return { stream: simulateReadableStream({ chunks: [
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: ANSWER },
        { type: "text-end", id: "t" },
        FINISH,
      ] }) };
    },
  });
  const auth = createAuthService({
    databasePath: ":memory:", jwtSecret: randomBytes(32).toString("hex"),
    adminUsername: "conversation-admin", adminPassword: PASSWORD,
  });
  t.after(() => auth.close());
  const app = createApp({ model, auth, ndjsonFlushMs: 0 });
  const login = await app.request("/api/v1/auth/login", {
    method: "POST", headers: JSON_HEADERS,
    body: JSON.stringify({ username: "conversation-admin", password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  assert.match(cookie, /^ai_tutor_session=/);
  const session = await login.json() as AuthSession;
  return {
    app, auth, model, session,
    holdNext() { const gate = streamGate(); queued.push(gate); return gate; },
    failNext() { queued.push(new Error("synthetic provider failure")); },
    post: (body: unknown, signal?: AbortSignal) => app.request(CHAT, {
      method: "POST", headers: { ...JSON_HEADERS, Cookie: cookie }, body: JSON.stringify(body), signal,
    }),
    async detail(id: string): Promise<ConversationDetail> {
      const response = await app.request(`${HISTORY}/${id}`, { headers: { Cookie: cookie } });
      assert.equal(response.status, 200);
      return response.json();
    },
  };
}

async function completed(response: Response) {
  assert.equal(response.status, 200);
  const id = response.headers.get("X-Conversation-Id");
  assert.ok(id);
  assert.equal(await bounded(response.text()), ANSWER);
  return id;
}

async function seed(f: Awaited<ReturnType<typeof fixture>>) {
  const id = await completed(await f.post({ messages: [{ role: "user", content: "已完成原题", image: IMAGE }] }));
  return { id, saved: await f.detail(id) };
}

test("errors and truncated follow-ups preserve every completed message and the existing conversation metadata", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t);
  const { id, saved } = await seed(f);
  f.failNext();
  const early = await f.post({ conversationId: id, messages: [{ role: "user", content: "尚未开始的追问" }] });
  assert.equal(early.status, 502);
  assert.equal((await early.json()).error.code, "LLM_UNAVAILABLE");
  assert.deepEqual(await f.detail(id), saved);
  for (const ending of ["fail", "truncate"] as const) {
    const gate = f.holdNext();
    const controller = new AbortController();
    t.after(() => controller.abort());
    const response = await bounded(f.post({ conversationId: id, messages: [{ role: "user", content: "失败的追问" }] }, controller.signal));
    assert.equal(response.status, 200);
    gate[ending]();
    assert.match(await bounded(response.text()), /尚未完成.*连接中断了/s);
    assert.deepEqual(await f.detail(id), saved);
  }
  assert.equal(await completed(await f.post({ conversationId: id, messages: [{ role: "user", content: "有效追问" }] })), id);
  assert.equal((await f.detail(id)).messages.length, saved.messages.length + 2);
  assert.doesNotMatch(JSON.stringify(f.model.doStreamCalls.at(-1)!.prompt), /失败的追问|尚未开始的追问/);
});

test("cancelling an NDJSON response reader discards its partial follow-up and releases the same conversation", async (t) => {
  const f = await fixture(t);
  const { id, saved } = await seed(f);
  const gate = f.holdNext();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await bounded(f.post({ conversationId: id, messages: [{ role: "user", content: "取消的追问" }], reasoning: true }, controller.signal));
  const reader = response.body!.getReader();
  assert.equal(new TextDecoder().decode((await bounded(reader.read())).value), '{"type":"text","text":"尚未完成"}\n');
  await bounded(reader.cancel());
  await bounded(gate.released.promise);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(await f.detail(id), saved);
  assert.equal(await completed(await f.post({ conversationId: id, messages: [{ role: "user", content: "有效追问" }] })), id);
  const prompt = f.model.doStreamCalls.at(-1)!.prompt;
  assert.equal(prompt.length, 4);
  assert.doesNotMatch(JSON.stringify(prompt), /取消的追问/);
});

test("a failed assistant insert rolls back an existing conversation's messages, revision and metadata before retry", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t);
  const { id, saved } = await seed(f);
  const revision = () => f.auth.database.prepare("SELECT revision FROM tutoring_conversations WHERE id=? AND user_id=?").get(id, f.session.user.id)!.revision;
  const beforeRevision = revision();
  f.auth.database.exec("CREATE TRIGGER reject_test_answer BEFORE INSERT ON tutoring_messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END");
  const response = await f.post({ conversationId: id, messages: [{ role: "user", content: "保存失败的追问" }], reasoning: true });
  assert.equal(response.status, 200);
  const events = (await bounded(response.text())).trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.at(-1).type, "error");
  assert.equal(events.at(-1).code, "CONVERSATION_SAVE_FAILED");
  assert.deepEqual(await f.detail(id), saved);
  assert.equal(revision(), beforeRevision);
  f.auth.database.exec("DROP TRIGGER reject_test_answer");
  assert.equal(await completed(await f.post({ conversationId: id, messages: [{ role: "user", content: "重新保存" }] })), id);
  assert.equal((await f.detail(id)).messages.length, saved.messages.length + 2);
  assert.equal(revision(), Number(beforeRevision) + 1);
});
