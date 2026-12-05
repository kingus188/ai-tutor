import assert from "node:assert/strict";
import { crc32, deflateSync } from "node:zlib";
import { test, type TestContext } from "node:test";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { TutoringChatRequest } from "@ai-tutor/shared";
import { createApp } from "../src/app";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { rejectInserts, testDatabase, type TestDatabase } from "./support/database";

const PATH = "/api/v1/tutoring";
const IMAGE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==";
const USER = { role: "user", content: "原题", image: IMAGE } as const;
const THINKING = "private-reasoning-must-not-persist";

test("three busy attempts preserve the original image, owner and execution for a successful retry", async t => {
  const f = await fixture(t);
  f.mode("busy");
  const failed = await f.chat();
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).error.code, "UPSTREAM_BUSY");
  const id = failed.headers.get("X-Execution-Id")!;
  assert.equal((await f.repository.executions.detail("owner-a", id)).errorCode, "UPSTREAM_BUSY");
  assert.equal(f.model.doStreamCalls.length, 3);
  f.mode("ok");
  const resumed = await f.app.request(PATH + "/executions/" + id + "/resume", {
    method: "POST", headers: { "X-Agent-Owner": "owner-a", "Content-Type": "application/json" }, body: "{}"
  });
  assert.equal(await resumed.text(), "答案=2");
  assert.equal(resumed.headers.get("X-Execution-Id"), id);
  assert.equal(f.model.doStreamCalls.length, 4);
  const history = await (await f.detail(resumed.headers.get("X-Conversation-Id")!)).json();
  assert.deepEqual(history.messages.map((item: {content: string}) => item.content), [USER.content, "答案=2"]);
  assert.equal(history.messages[0].image, IMAGE);
});

test("clear soft-deletes only the owner history and blocks reads, continuation and execution replay", async (t) => {
  const f = await fixture(t);
  const first = await f.chat();
  const id = first.headers.get("X-Conversation-Id")!;
  const executionId = first.headers.get("X-Execution-Id")!;
  await first.text();
  const other = await f.chat([USER], undefined, "owner-b");
  const otherId = other.headers.get("X-Conversation-Id")!;
  await other.text();
  const calls = f.model.doStreamCalls.length;
  const retained = ["agent_conversations", "agent_messages", "agent_executions", "agent_durable_commits"];
  const counts = await Promise.all(retained.map(async (table) => (await f.db.one<any>(`SELECT count(*) AS n FROM ${table}`))!.n));
  const headers = { "X-Agent-Owner": "owner-a", "Content-Type": "application/json" };
  const clear = () => f.app.request(`${PATH}/conversations`, { method: "DELETE", headers });
  assert.equal((await f.app.request(`${PATH}/conversations`, { method: "DELETE" })).status, 400);
  assert.deepEqual(await (await clear()).json(), { deletedCount: 1 });
  assert.deepEqual(await (await f.list()).json(), []);
  assert.deepEqual(await (await f.app.request(`${PATH}/conversations?includeIncomplete=true`, { headers })).json(), []);
  assert.equal((await f.detail(id)).status, 404);
  assert.equal((await f.chat([{ role: "user", content: "again" }], id)).status, 404);
  for (const [method, suffix] of [["GET", ""], ["POST", "/stop"], ["POST", "/resume"]])
    assert.equal((await f.app.request(`${PATH}/executions/${executionId}${suffix}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) })).status, 404);
  assert.equal(f.model.doStreamCalls.length, calls);
  assert.equal((await f.detail(otherId, "owner-b")).status, 200);
  assert.deepEqual(await Promise.all(retained.map(async (table) => (await f.db.one<any>(`SELECT count(*) AS n FROM ${table}`))!.n)), counts);
  assert.equal(typeof (await f.db.one<any>("SELECT deleted_at FROM agent_conversations WHERE id=$1", [id]))!.deleted_at, "number");
  assert.deepEqual(await (await clear()).json(), { deletedCount: 0 });
  assert.deepEqual(await (await new ConversationRepository(f.db).init()).list("owner-a", true), []);
  const fresh = await f.chat(); await fresh.text();
  assert.equal((await (await f.list()).json()).length, 1);
});

test("single delete retains the target's data and leaves a different running turn alone", async t => {
  const f = await fixture(t);
  const first = await f.chat();
  const id = first.headers.get("X-Conversation-Id")!;
  const execution = first.headers.get("X-Execution-Id")!;
  await first.text();
  const running = await f.repository.begin("owner-a", { messages: [USER] });
  const live = await f.repository.executions.start("owner-a", running.id, { messages: [USER] }, running.revision);
  const remove = (target: string, owner = "owner-a") => f.app.request(`${PATH}/conversations/${target}`, { method: "DELETE", headers: { "X-Agent-Owner": owner } });
  assert.equal((await remove(id, "owner-b")).status, 404);
  assert.equal((await remove(running.id)).status, 409);
  running.release();
  assert.equal((await remove(running.id)).status, 409);
  const checkpoints = () => f.db.query("SELECT seq FROM agent_durable_commits WHERE conversation_id=$1 ORDER BY seq", [id]);
  const before = await checkpoints();
  assert.ok(before.length);
  assert.deepEqual(await (await remove(id)).json(), { id });
  assert.equal((await remove(id)).status, 404);
  assert.equal((await f.detail(id)).status, 404);
  assert.equal((await f.chat([USER], id)).status, 404);
  for (const [method, suffix] of [["GET", ""], ["GET", "/events"], ["POST", "/resume"]])
    assert.equal((await f.app.request(`${PATH}/executions/${execution}${suffix}`, {method, headers: {"X-Agent-Owner":"owner-a", "Content-Type":"application/json"}, ...(method === "POST" && {body:"{}"})})).status, 404);
  assert.deepEqual((await f.repository.list("owner-a", true)).map(c => c.id), [running.id]);
  assert.equal((await f.repository.executions.detail("owner-a", live)).status, "running");
  assert.deepEqual(await f.db.query("SELECT content,image FROM agent_messages WHERE conversation_id=$1 ORDER BY position", [id]), [
    {content: USER.content, image: IMAGE}, {content: "答案=2", image: null},
  ]);
  assert.equal((await f.db.one("SELECT status FROM agent_executions WHERE id=$1", [execution]))?.status, "completed");
  assert.deepEqual(await checkpoints(), before);
  await f.repository.executions.cancel("owner-a", live);
});

test("clear blocks completed replay when deletion happens while the resume body is being read", { timeout: 5000 }, async (t) => {
  const f = await fixture(t);
  const first = await f.chat();
  const executionId = first.headers.get("X-Execution-Id")!;
  await first.text();
  const calls = f.model.doStreamCalls.length;
  let readStarted!: () => void;
  const reading = new Promise<void>((resolve) => { readStarted = resolve; });
  let bodyController!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { bodyController = controller; },
    pull() { readStarted(); },
  }, { highWaterMark: 0 });
  const headers = { "X-Agent-Owner": "owner-a", "Content-Type": "application/json", "Content-Length": "2" };
  const init: RequestInit & { duplex: "half" } = { method: "POST", headers, body, duplex: "half" };
  const pending = f.app.request(`${PATH}/executions/${executionId}/resume`, init);
  await reading;
  const cleared = await f.app.request(`${PATH}/conversations`, { method: "DELETE", headers: { "X-Agent-Owner": "owner-a" } });
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { deletedCount: 1 });
  bodyController.enqueue(new TextEncoder().encode("{}"));
  bodyController.close();
  const replay = await pending;
  assert.equal(replay.status, 404);
  assert.equal((await replay.json()).error.code, "EXECUTION_NOT_FOUND");
  assert.equal(f.model.doStreamCalls.length, calls);
});

test("clear is atomic while any conversation is active, including an unfinished first turn", async (t) => {
  const f = await fixture(t);
  const request: TutoringChatRequest = { messages: [USER] };
  const saved = await f.repository.begin("owner-a", request); saved.complete("saved"); saved.release();
  const active = await f.repository.begin("owner-a", request);
  const executionId = await f.repository.executions.start("owner-a", active.id, request, active.revision);
  await assert.rejects(async () => await f.repository.clear("owner-a"), { code: "CONVERSATION_BUSY" });
  assert.equal((await f.repository.list("owner-a", true)).length, 2);
  // The durable running status still protects a turn after its in-memory lock is released.
  active.release();
  await assert.rejects(async () => await f.repository.clear("owner-a"), { code: "CONVERSATION_BUSY" });
  await f.repository.executions.cancel("owner-a", executionId);
  assert.equal(await f.repository.clear("owner-a"), 2);
  assert.deepEqual(await f.repository.list("owner-a", true), []);
});

const USAGE = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };

// A fixture on a `shared` database that an earlier fixture used acts as a process restart.
async function fixture(t: TestContext, shared?: TestDatabase, answer = "答案=2") {
  const db = shared ?? (await testDatabase(t));
  const repository = await new ConversationRepository(db).init();
  db.onClose(() => repository.executions.shutdown());
  let mode: "ok" | "fail" | "empty" | "wait" | "busy" = "ok";
  const model = new MockLanguageModelV4({ doStream: async ({ abortSignal }) => {
    if (mode === "busy") throw new APICallError({ message: "overloaded", statusCode: 503,
      responseHeaders: { "retry-after": "0" }, url: "https://model.invalid", requestBodyValues: {} });
    if (mode === "fail") throw new Error("synthetic provider failure");
    const current = mode;
    return { stream: new ReadableStream({ start(controller) {
      const abort = () => controller.error(abortSignal!.reason);
      if (current === "wait") abortSignal!.addEventListener("abort", abort, { once: true });
      controller.enqueue({ type: "reasoning-start", id: "r" });
      controller.enqueue({ type: "reasoning-delta", id: "r", delta: THINKING });
      controller.enqueue({ type: "reasoning-end", id: "r" });
      if (current !== "empty") {
        controller.enqueue({ type: "text-start", id: "t" });
        controller.enqueue({ type: "text-delta", id: "t", delta: current === "wait" ? "partial" : answer });
        if (current === "wait") return;
        controller.enqueue({ type: "text-end", id: "t" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: USAGE });
      controller.close();
    } }) };
  } });
  const app = createApp({ model, conversations: repository, streamEventFlushMs: 0 });
  const headers = (owner?: string) => ({ "Content-Type": "application/json", ...(owner === undefined ? {} : { "X-Agent-Owner": owner }) });
  // Stop this "process"; the database stays for a restarted fixture.
  const close = () => repository.executions.shutdown();
  return {
    db, repository, app, model, close,
    mode: (value: typeof mode) => { mode = value; },
    chat: (messages: unknown[] = [USER], id?: string, owner: string | undefined = "owner-a", reasoning = false, turnSize?: number) => app.request(`${PATH}/chat`, { method: "POST", headers: headers(owner), body: JSON.stringify({ messages, ...(id ? { conversationId: id } : {}), reasoning, ...(turnSize === undefined ? {} : { turnSize }) }) }),
    list: (owner = "owner-a") => app.request(`${PATH}/conversations`, { headers: headers(owner) }),
    detail: (id: string, owner = "owner-a") => app.request(`${PATH}/conversations/${id}`, { headers: headers(owner) }),
  };
}

test("attention polling picks up the first saved image and later text-only turns", async t => {
  const f = await fixture(t);
  const headers = { "X-Agent-Owner": "owner-a" };
  const list = (filter: string) => f.app.request(`${PATH}/conversations?needsAttention=${filter}`, { headers });
  const question = { role: "user", content: "继续" };
  const first = await f.chat([question]);
  const id = first.headers.get("X-Conversation-Id")!;
  await first.text();
  assert.deepEqual(await (await list("true")).json(), []);
  const [text] = await (await list("false")).json();
  assert.deepEqual([text.id, text.revision, text.needsAttention], [id, 1, false]);

  const foreign = await f.chat([USER], undefined, "owner-b");
  await foreign.text();
  const photo = await f.chat([USER], id);
  await photo.text();
  const [item] = await (await list("true")).json();
  assert.deepEqual([item.id, item.revision, item.needsAttention], [id, 2, true]);
  f.mode("fail");
  await (await f.chat([question], id)).text();
  assert.equal((await (await f.detail(id)).json()).revision, 2);
  f.mode("ok");
  await (await f.chat([question], id)).text();
  const detail = await (await f.detail(id)).json();
  assert.deepEqual([detail.needsAttention, detail.revision, detail.messages.length], [true, 3, 6]);
  assert.equal(detail.messages[2].image, IMAGE);
  assert.equal(detail.messages[5].content, "答案=2");
  assert.deepEqual((await (await list("true")).json()).map((c: { id: string; revision: number }) => [c.id, c.revision]), [[id, 3]]);
  assert.equal((await list("typo")).status, 400);
  await f.repository.remove("owner-a", id);
  assert.deepEqual(await (await list("true")).json(), []);
});

test("a multi-photo title uses the whole first turn, without delaying or renaming a follow-up", { timeout: 5000 }, async t => {
  const answer = "两张图都是一元二次方程，可以用求根公式。";
  const f = await fixture(t, undefined, answer);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const topic = "一元二次方程的求根公式";
  const titleModel = new MockLanguageModelV4({ doGenerate: async () => {
    await gate;
    return { content: [{ type: "text", text: JSON.stringify({ title: topic }) }], finishReason: { unified: "stop", raw: undefined }, usage: USAGE, warnings: [] };
  } });
  const app = createApp({ model: f.model, titleModel, conversations: f.repository });
  const chat = (body: unknown) => app.request(`${PATH}/chat`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Owner": "owner-a" }, body: JSON.stringify(body) });
  const messages = [{ ...USER, content: "" }, { ...USER, content: "两张图里的方程怎么解？" }];
  const first = await chat({ turnSize: 2, messages });
  const id = first.headers.get("X-Conversation-Id")!;
  assert.equal(await first.text(), answer);
  assert.equal((await f.repository.detail("owner-a", id)).title, messages[1]!.content);
  const next = await chat({ conversationId: id, messages: [{ role: "user", content: "换个话题" }] });
  assert.equal(await next.text(), answer);
  let stopped = false;
  const shutdown = f.repository.executions.shutdown().then(() => { stopped = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(stopped, false, "shutdown waits for the detached title write");
  finish();
  await shutdown;
  assert.equal((await f.repository.list("owner-a"))[0]!.title, topic);
  assert.equal(titleModel.doGenerateCalls.length, 1);
  const prompt = JSON.stringify(titleModel.doGenerateCalls[0]!.prompt);
  assert.ok(prompt.includes(messages[1]!.content) && prompt.includes(answer));
  assert.ok(!prompt.includes("iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==") && !prompt.includes("换个话题"));
});

test("unknown photo topics stay neutral; title failures preserve the saved question and answer", async t => {
  const f = await fixture(t, undefined, "请补充清晰的题目。");
  for (const [caption, result, expected] of [["帮我看看", '{"title":null}', "图片提问"], ["如何求三角形面积？", "malformed", "如何求三角形面积？"]] as const) {
    const titleModel = new MockLanguageModelV4({ doGenerate: async () => ({ content: [{ type: "text", text: result }], finishReason: { unified: "stop", raw: undefined }, usage: USAGE, warnings: [] }) });
    const app = createApp({ model: f.model, titleModel, conversations: f.repository });
    const res = await app.request(`${PATH}/chat`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Owner": "owner-a" }, body: JSON.stringify({ messages: [{ ...USER, content: caption }] }) });
    assert.equal(await res.text(), "请补充清晰的题目。");
    await new Promise<void>(resolve => setImmediate(resolve));
    const saved = await f.repository.detail("owner-a", res.headers.get("X-Conversation-Id")!);
    assert.equal(saved.title, expected);
    assert.equal(saved.messages.at(-1)?.content, "请补充清晰的题目。");
    assert.equal(titleModel.doGenerateCalls.length, 1);
  }
});

test("a live title is not capped in output; one that comes back too long is shortened by a second request", async t => {
  const long = "勾股定理".repeat(25);
  for (const [shortened, expected] of [["勾股定理的应用", "勾股定理的应用"], ["长".repeat(81), "勾股定理怎么用？"]] as const) {
    const f = await fixture(t, undefined, "这是勾股定理的应用。");
    const titleModel = new MockLanguageModelV4({ doGenerate: async ({ prompt }) => {
      const title = JSON.stringify(prompt).includes("Shorten this conversation title") ? shortened : long;
      return { content: [{ type: "text", text: JSON.stringify({ title }) }], finishReason: { unified: "stop", raw: undefined }, usage: USAGE, warnings: [] };
    } });
    const app = createApp({ model: f.model, titleModel, conversations: f.repository });
    const res = await app.request(`${PATH}/chat`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Owner": "owner-a" }, body: JSON.stringify({ messages: [{ ...USER, content: "勾股定理怎么用？" }] }) });
    await res.text();
    await f.repository.executions.shutdown();
    // Still too long after shortening: the provisional title stays.
    assert.equal((await f.repository.detail("owner-a", res.headers.get("X-Conversation-Id")!)).title, expected);
    assert.equal(titleModel.doGenerateCalls.length, 2);
    assert.ok(titleModel.doGenerateCalls.every((call) => call.maxOutputTokens === undefined));
    // Only the title goes back to be shortened, not the question or the answer.
    const second = JSON.stringify(titleModel.doGenerateCalls[1]!.prompt);
    assert.ok(second.includes(long) && !second.includes("勾股定理怎么用") && !second.includes("应用。"));
  }
});

test("shared originals survive database reopen, full-prefix resend and durable execution resume without persisting bytes", async (t) => {
  const shared = await testDatabase(t);
  const imageId = "171c07e8-323b-47c1-a521-49ea182958bc", token = "c".repeat(64);
  const headers = { "Content-Type": "application/json", "X-Agent-Owner": "student-a", "X-Ruoyu-Shared-Originals": "1", "X-Ruoyu-Learning-Token": token };
  let id: string | undefined, attaches = 0, reads = 0;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("X-Ruoyu-Learning-Token"), token);
    const input = JSON.parse(String(init.body));
    if (url.pathname === "/learning/originals/attach") {
      id ??= input.conversationId;
      assert.deepEqual(input, { image: IMAGE, conversationId: id }); attaches++;
      return Response.json({ imageId });
    }
    assert.equal(url.pathname, "/learning/originals/read");
    assert.deepEqual(input, { imageId, conversationId: id }); reads++;
    return Response.json({ image: IMAGE });
  });
  async function open() {
    const f = await fixture(t, shared);
    const app = createApp({ model: f.model, conversations: f.repository, learningUrl: "http://fixture.test/learning/" });
    const post = (route: string, data: unknown) => app.request(PATH + route, { method: "POST", headers, body: JSON.stringify(data) });
    return { ...f, app, post };
  }
  let session = await open();
  const seed = await session.post("/chat", { messages: [USER] });
  assert.equal(await seed.text(), "答案=2"); assert.equal(attaches, 1);
  assert.equal(seed.headers.get("X-Conversation-Id"), id);
  async function checkDisk(f: typeof session) {
    for (const table of ["agent_messages", "agent_executions", "agent_durable_commits"]) {
      const data = JSON.stringify(await f.db.query<any>(`SELECT * FROM ${table}`));
      assert.ok(!data.includes("iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg=="), table); assert.ok(data.includes(imageId), table);
      assert.ok(!data.includes(token), table);
    }
  }
  await checkDisk(session); await session.close();
  session = await open();
  const detail = () => session.app.request(`${PATH}/conversations/${id}`, { headers });
  const denied = await session.app.request(`${PATH}/conversations/${id}`, { headers: { "X-Agent-Owner": "student-a" } });
  assert.notEqual(denied.status, 200);
  const foreignReads = reads;
  for (const suffix of ['stop','resume']) {
    const denied = await session.app.request(`${PATH}/executions/${seed.headers.get('X-Execution-Id')}/${suffix}`, { method:'POST', headers:{ ...headers, 'X-Agent-Owner':'another-owner' }, body:'{}' });
    assert.equal(denied.status,404);
  }
  assert.equal(reads, foreignReads);
  const history = await (await detail()).json(); assert.equal(history.messages[0].image, IMAGE);
  const follow = { role: "user", content: "继续" };
  const before = reads;
  session.mode("fail");
  const failed = await session.post("/chat", { conversationId: id, messages: [...history.messages, follow] });
  await failed.text(); assert.equal(attaches, 1); assert.equal(reads-before, 1);
  const execution = failed.headers.get("X-Execution-Id"); assert.ok(execution);
  session.mode("ok");
  const resumed = await session.post(`/executions/${execution}/resume`, {});
  assert.equal(await resumed.text(), "答案=2"); assert.equal(attaches, 1);
  const prompt = session.model.doStreamCalls.at(-1)!.prompt;
  assert.ok(JSON.stringify(prompt).includes('"data":"iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg=="')); assert.ok(!JSON.stringify(prompt).includes(token));
  assert.equal((await (await detail()).json()).messages.length, 4); await checkDisk(session);
  const readOnly = { ...headers, "X-Ruoyu-Shared-Originals": "0" };
  const viewed = await (await session.app.request(`${PATH}/conversations/${id}`, { headers: readOnly })).json();
  assert.equal(viewed.messages[0].image, IMAGE);
  const last = await session.app.request(`${PATH}/chat`, { method: 'POST', headers: readOnly, body: JSON.stringify({ conversationId: id, messages: [...viewed.messages, { role: 'user', content: '另一张', image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC' }] }) });
  assert.equal(await last.text(), '答案=2'); assert.equal(attaches, 1); await checkDisk(session);
  assert.equal((await session.repository.detail('student-a', id!)).messages.at(-2)?.image, 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC');
});

test("shared writes compare a legacy prefix by original bytes and never re-inline its equivalent spelling", async t => {
  const f = await fixture(t), raw = IMAGE, alternate = IMAGE.replace(/=+$/, "");
  const turn = await f.repository.begin("student", { messages: [{ ...USER, image: raw }] }); await turn.complete("old"); turn.release();
  const historical = await (await f.app.request(`${PATH}/conversations/${turn.id}?execution=true`, { headers: { 'X-Agent-Owner':'student' } })).json();
  assert.equal(Object.hasOwn(historical, 'execution'), false);
  const id = "022b3eac-f56a-456b-aa15-edf100c74ab6";
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    assert.deepEqual(JSON.parse(String(init.body)), { conversationId: turn.id, image: raw }); calls++;
    return Response.json({ imageId: id });
  });
  const app = createApp({ model: f.model, conversations: f.repository, learningUrl: "http://fixture.test/" });
  const r = await app.request(`${PATH}/chat`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Owner": "student", "X-Ruoyu-Shared-Originals": "1", "X-Ruoyu-Learning-Token": "c".repeat(64) }, body: JSON.stringify({ conversationId: turn.id, messages: [{ ...USER, image: alternate }, { role: "assistant", content: "old" }, { role: "user", content: "继续" }] }) });
  assert.equal(await r.text(), "答案=2"); assert.equal(calls, 1);
  const request = String((await f.db.one<any>("SELECT request FROM agent_executions"))!.request);
  assert.ok(request.includes(id)); assert.ok(!request.includes("data:image"));
});

test("attach failure never dispatches or falls back to inline storage; restored originals survive follow-ups above the former upload limit", async t => {
  const f = await fixture(t), imageId = 'af714c14-65a6-4845-a19d-16bdbb2d66f0', image =  'data:image/png;base64,'+Buffer.concat([Buffer.from(IMAGE.split(',')[1], 'base64'), Buffer.alloc(3_225_000)]).toString('base64');
  const app = createApp({ model: f.model, conversations: f.repository, learningUrl: 'http://fixture.test/' });
  const headers = { 'Content-Type': 'application/json', 'X-Agent-Owner': 'student', 'X-Ruoyu-Shared-Originals': '1', 'X-Ruoyu-Learning-Token': 'a'.repeat(64) };
  const post = (conversationId?: string) => app.request(`${PATH}/chat`, { method:'POST', headers, body: JSON.stringify({ conversationId, messages:[{ ...USER, image }] }) });
  let fail = true;
  t.mock.method(globalThis, 'fetch', async (url: URL) => fail ? new Response('private upstream detail', {status: 403}) : Response.json(url.pathname.endsWith('/read') ? { image } : { imageId }));
  const rejected = await post(); assert.equal(rejected.status, 503); assert.equal((await rejected.json()).error.code, 'SHARED_ORIGINAL_UNAVAILABLE');
  assert.equal(f.model.doStreamCalls.length, 0); assert.deepEqual(await f.repository.list('student', true), []);
  fail = false;
  const r = await post(); assert.equal(await r.text(), '答案=2'); const id = r.headers.get('X-Conversation-Id')!;
  fail = true; const denied = await post(id); assert.equal(denied.status,503); assert.equal(f.model.doStreamCalls.length,1);
  fail = false; const large = await post(id); assert.equal(large.status,200); await large.text();
  assert.equal(f.model.doStreamCalls.length,2); assert.equal((await f.repository.detail('student',id)).messages.length,4);
});

test("sessions save text/images, survive reopen and continue with only the new user message", async (t) => {
  const shared = await testDatabase(t);
  let session = await fixture(t, shared);
  const response = await session.chat();
  const id = response.headers.get("X-Conversation-Id")!;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.equal(await response.text(), "答案=2");
  const before = await (await session.detail(id)).json();
  assert.deepEqual(before.messages, [USER, { role: "assistant", content: "答案=2" }]);
  assert.equal((await (await session.list()).json())[0].id, id);
  await session.close();
  session = await fixture(t, shared);
  assert.deepEqual(await (await session.detail(id)).json(), before);
  const followup = await session.chat([{ role: "user", content: "为什么" }], id);
  assert.equal(await followup.text(), "答案=2");
  assert.match(JSON.stringify(session.model.doStreamCalls[0].prompt), /image\/png/);
  assert.match(JSON.stringify(session.model.doStreamCalls[0].prompt), /原题.*答案=2.*为什么/s);
  assert.equal((await (await session.detail(id)).json()).messages.length, 4);
});

test("owners isolate lists, reads and continuation before any model call", async (t) => {
  const f = await fixture(t);
  const response = await f.chat();
  const id = response.headers.get("X-Conversation-Id")!;
  await response.text();
  const calls = f.model.doStreamCalls.length;
  assert.deepEqual(await (await f.list("owner-b")).json(), []);
  assert.equal((await f.detail(id, "owner-b")).status, 404);
  assert.equal((await f.chat([{ role: "user", content: "x" }], id, "owner-b")).status, 404);
  assert.equal((await f.app.request(`${PATH}/conversations`)).status, 400);
  assert.equal((await f.app.request(`${PATH}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages: [USER], conversationId: id }) })).status, 400);
  assert.equal((await f.app.request(`${PATH}/conversations`, { headers: { "X-Agent-Owner": "x".repeat(129) } })).status, 400);
  assert.equal(f.model.doStreamCalls.length, calls);
});

test("unchanged stateless calls create neither saved conversations nor durable journals", async (t) => {
  const f = await fixture(t);
  const response = await f.app.request(`${PATH}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages: [USER] }) });
  assert.equal(response.headers.get("X-Conversation-Id"), null);
  assert.equal(await response.text(), "答案=2");
  assert.equal((await f.db.one<any>("SELECT count(*) AS n FROM agent_conversations"))!.n, 0);
  assert.equal((await f.db.one<any>("SELECT count(*)::int AS n FROM agent_durable_commits"))!.n, 0);
});

test("reasoning is streamed but absent from saved messages and the durable journal", async (t) => {
  const f = await fixture(t);
  const response = await f.chat([USER], undefined, "owner-a", true);
  const id = response.headers.get("X-Conversation-Id")!;
  assert.match(await response.text(), new RegExp(THINKING));
  assert.doesNotMatch(JSON.stringify(await (await f.detail(id)).json()), new RegExp(THINKING));
  assert.doesNotMatch(JSON.stringify(await f.db.query<any>("SELECT writes FROM agent_durable_commits")), new RegExp(THINKING));
});

test("saved history accepts an exact prefix and rejects attempts to rewrite it", async (t) => {
  const f = await fixture(t);
  const initial = await f.chat();
  const id = initial.headers.get("X-Conversation-Id")!;
  await initial.text();
  const messages = (await (await f.detail(id)).json()).messages;
  const exact = await f.chat([...messages, { role: "user", content: "再讲一次" }], id);
  assert.equal(await exact.text(), "答案=2");
  const calls = f.model.doStreamCalls.length;
  assert.equal((await f.chat([{ ...USER, content: "伪造原题" }, { role: "user", content: "再讲一次" }], id)).status, 409);
  assert.equal(f.model.doStreamCalls.length, calls);
});

test("multi-image turns preserve every image through follow-ups, history and durable model input", async (t) => {
  const shared = await testDatabase(t);
  let f = await fixture(t, shared);
  const first = await f.chat([{ role: "user", content: "Start" }]); await first.text();
  const id = first.headers.get("X-Conversation-Id")!;
  // Two generated worksheets, in order: “1+1=?” and “2+1=?”.
  const pages = [
    "iVBORw0KGgoAAAANSUhEUgAAADwAAAAUAQAAAAD5eGOEAAAAS0lEQVR4nGP8zwAGH5kgNAMDFsYvhgt/wYw/DA/+N4AYHD8cYGr+q4BZfw++//f///8PDH+/v5MDMZgYGBgfQtRwMIBtYSTGLiIYAH8HHPYADmGWAAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAADwAAAAUAQAAAAD5eGOEAAAATUlEQVR4nGP8zwAGH5kgNAMDFsYvhgt/wYy/DA/+N4AYHD8cYGr+q4BZfw++//f///8PDL+/v5MDMZj+MDA+BKt5ycEAtoWRGLuIYAAAH0Qe2g5ebxEAAAAASUVORK5CYII=",
  ];
  const images = pages.map((page, i) => ({ ...USER, image: `data:image/png;base64,${page}`, content: i === 0 ? "" : "Compare both" }));
  function assertPageOrder(prompt: unknown) {
    const wire = JSON.stringify(prompt);
    const first = wire.indexOf(pages[0]), second = wire.indexOf(pages[1]);
    assert.ok(first >= 0 && second > first && wire.indexOf("Compare both") > second);
  }
  const batch = await f.chat(images, id, "owner-a", false, 2);
  assert.equal(batch.status, 200); assert.equal(await batch.text(), "答案=2");
  assert.equal(f.model.doStreamCalls.length, 2, "one model answer for the batch after the opening turn");
  assertPageOrder(f.model.doStreamCalls[1].prompt);
  await f.close(); f = await fixture(t, shared);
  const messages = (await (await f.detail(id)).json()).messages;
  assert.deepEqual(messages.slice(2), [...images, { role: "assistant", content: "答案=2" }]);
  const next = await f.chat([{ role: "user", content: "Why?" }], id);
  assert.equal(next.status, 200); await next.text();
  assertPageOrder(f.model.doStreamCalls[0].prompt);
  assert.equal((await (await f.detail(id)).json()).messages.length, 7);
  const full = await f.chat([...messages, ...images], id, "owner-a", false, 2);
  assert.equal(full.status, 409, "a stale history prefix is still rejected");
});

test("nine originals exceeding the former upload limit survive reopening and a text-only question about page one", async t => {
  const shared = await testDatabase(t);
  let f = await fixture(t, shared);
  function chunk(type: string, bytes: Buffer) {
    const name = Buffer.from(type);
    const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    checksum.writeUInt32BE(crc32(bytes, crc32(name)));
    return Buffer.concat([length, name, bytes, checksum]);
  }
  // Deterministic RGB noise produces real, distinct, incompressible PNG pages.
  const header = Buffer.from("00000258000002000802000000", "hex");
  const images = Array.from({length:9}, (_, index) => {
    const raw = Buffer.alloc(512 * 1801);
    let state = index + 1;
    for (let y=0; y<512; y++) for (let x=1; x<=1800; x++) {
      state = (Math.imul(state,1664525) + 1013904223) >>> 0;
      raw[y*1801+x] = state >>> 24;
    }
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a","hex"),chunk("IHDR",header),chunk("IDAT",deflateSync(raw)),chunk("IEND",Buffer.alloc(0))]);
    return {...USER,content:"Page " + (index+1),image:"data:image/png;base64,"+png.toString("base64")};
  });
  assert.ok(Buffer.byteLength(JSON.stringify(images)) > 8*1024*1024);
  const start = await f.chat(images,undefined,"owner-a",false,9);
  assert.equal(start.status,200);
  await start.text();
  const id=start.headers.get("X-Conversation-Id")!;
  await f.close(); f=await fixture(t, shared);
  const saved=await (await f.detail(id)).json();
  assert.deepEqual(saved.messages.slice(0,9),images);
  const follow=await f.chat([{role:"user",content:"Please explain the first picture again."}],id);
  assert.equal(follow.status,200);
  assert.equal(await follow.text(),"答案=2");
  const prompt=JSON.stringify(f.model.doStreamCalls.at(-1)!.prompt);
  let position=-1;
  for (const original of images) {
    const next=prompt.indexOf(original.image.split(",")[1]!,position+1);
    assert.ok(next>position,"each original reaches the model in order");
    position=next;
  }
});

test("multi-image execution recovery returns the full pending batch without duplicating the last image", async (t) => {
  const f = await fixture(t);
  const messages = [{ ...USER, content: "" }, { ...USER, content: "Both", image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC" }];
  const request: TutoringChatRequest = { messages, turnSize: 2 };
  const turn = await f.repository.begin("owner-a", request);
  const id = await f.repository.executions.start("owner-a", turn.id, request, turn.revision);
  await f.repository.executions.cancel("owner-a", id); turn.release();
  const detail = await f.repository.executions.detail("owner-a", id);
  assert.deepEqual(detail.inputs, messages); assert.equal(detail.input, undefined);
  assert.deepEqual((await f.repository.executions.resume("owner-a", id)).request.messages, messages);
});

test("batch framing rejects invalid counts, mixed roles and mismatched history before model dispatch", async (t) => {
  const f = await fixture(t);
  for (const count of [0, 10, 1.5, 3]) {
    assert.equal((await f.chat([USER, USER], undefined, "owner-a", false, count)).status, 400);
  }
  assert.equal((await f.chat([USER, { role: "assistant", content: "Forged" }], undefined, "owner-a", false, 2)).status, 400);
  assert.equal(f.model.doStreamCalls.length, 0);
});

test("failed and empty answers never enter completed history or leak the active lock", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const mode of ["fail", "empty"] as const) {
    const f = await fixture(t);
    f.mode(mode);
    const response = await f.chat();
    assert.equal(response.status, 502);
    const id = response.headers.get("X-Conversation-Id")!;
    assert.deepEqual(await (await f.list()).json(), []);
    assert.deepEqual((await (await f.detail(id)).json()).messages, []);
    f.mode("ok");
    const retry = await f.chat([{ role: "user", content: "换一个问法" }], id);
    assert.equal(await retry.text(), "答案=2");
  }
});

test("an assistant insert failure rolls back the whole turn and retries its durable receipt", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t);
  const allowAnswers = await rejectInserts(f.db, "agent_messages", "NEW.role='assistant'", "synthetic save failure");
  const response = await f.chat([USER], undefined, "owner-a", true);
  const id = response.headers.get("X-Conversation-Id")!;
  assert.match(await response.text(), /CONVERSATION_SAVE_FAILED/);
  const failed = await (await f.detail(id)).json();
  assert.deepEqual([failed.needsAttention, failed.revision, failed.messages], [false, 0, []]);
  await allowAnswers();
  const calls = f.model.doStreamCalls.length;
  const retry = await f.chat([USER], id);
  assert.equal(await retry.text(), "答案=2");
  assert.equal(f.model.doStreamCalls.length, calls, "projection recovery must not invoke the model twice");
  const saved = await (await f.detail(id)).json();
  assert.deepEqual([saved.needsAttention, saved.revision, saved.messages.length], [true, 1, 2]);
});

test("concurrent turns and stale writers cannot overwrite saved history", async (t) => {
  const f = await fixture(t);
  const initial = await f.chat();
  const id = initial.headers.get("X-Conversation-Id")!;
  await initial.text();
  const request = { conversationId: id, messages: [{ role: "user" as const, content: "next" }] };
  const first = await f.repository.begin("owner-a", request);
  await assert.rejects(async () => await f.repository.begin("owner-a", request), /正在回答/);
  const other = await (await new ConversationRepository(f.db).init()).begin("owner-a", request);
  try {
    await first.complete("winner");
    await assert.rejects(other.complete("stale"), /对话已更新/);
    assert.equal((await f.repository.detail("owner-a", id)).messages.at(-1)!.content, "winner");
  } finally { first.release(); other.release(); }
});

test("cancelling a saved follow-up retains completed history and releases the session", { timeout: 5000 }, async (t) => {
  const f = await fixture(t);
  const initial = await f.chat();
  const id = initial.headers.get("X-Conversation-Id")!;
  await initial.text();
  const before = await (await f.detail(id)).json();
  let onReleased!: () => void;
  const released = new Promise<void>((resolve) => { onReleased = resolve; });
  const begin = f.repository.begin.bind(f.repository);
  t.mock.method(f.repository, "begin", async (owner: string, request: TutoringChatRequest) => {
    const turn = await begin(owner, request);
    const release = turn.release;
    turn.release = () => { release(); onReleased(); };
    return turn;
  });
  f.mode("wait");
  const response = await f.chat([{ role: "user", content: "cancelled input" }], id);
  const reader = response.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /partial/);
  await reader.cancel();
  const stop = await f.app.request(`${PATH}/executions/${response.headers.get("X-Execution-Id")}/stop`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Owner": "owner-a" } });
  assert.equal((await stop.json()).status, "cancelled");
  await released;
  assert.deepEqual(await (await f.detail(id)).json(), before);
  f.mode("ok");
  const next = await f.chat([{ role: "user", content: "cancelled input" }], id);
  assert.equal(await next.text(), "答案=2");
  const prompt = JSON.stringify(f.model.doStreamCalls.at(-1)!.prompt);
  assert.doesNotMatch(prompt, /partial/);
  assert.equal(prompt.match(/cancelled input/g)?.length, 1);
});

test("saving fails explicitly without storage and validates accumulated history before dispatch", async (t) => {
  const model = new MockLanguageModelV4();
  const unconfigured = createApp({ model });
  const response = await unconfigured.request(`${PATH}/chat`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Owner": "owner-a" }, body: JSON.stringify({ messages: [USER] }) });
  assert.equal(response.status, 503);
  assert.equal(model.doStreamCalls.length, 0);
  const f = await fixture(t);
  const turn = await f.repository.begin("owner-a", { messages: Array.from({ length: 79 }, () => ({ role: "user" as const, content: "x" })) });
  await turn.complete("answer"); turn.release();
  await assert.rejects(async () => await f.repository.begin("owner-a", { conversationId: turn.id, messages: [{ role: "user", content: "one too many" }] }), /历史超出限制/);
});

test("accumulated images are bounded without silently dropping saved history", async (t) => {
  const f = await fixture(t);
  const image = "data:image/png;base64," + "A".repeat(5_000_000);
  const turn = await f.repository.begin("owner-a", { messages: [{ role: "user", content: "one", image }] });
  await turn.complete("answer"); turn.release();
  const before = await f.repository.detail("owner-a", turn.id);
  await assert.rejects(async () => await f.repository.begin("owner-a", { messages: Array.from({length: 27}, () => ({ role: "user", content: "two", image })), turnSize: 1 }), /图片已满/);
  assert.deepEqual(await f.repository.detail("owner-a", turn.id), before);
  assert.equal(f.model.doStreamCalls.length, 0);
});

test("storage errors before dispatch return a safe failure without a model call", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t);
  await f.db.close(); // the database becomes unreachable
  const response = await f.chat();
  assert.equal(response.status, 500);
  assert.equal((await response.json()).error.code, "CONVERSATION_SAVE_FAILED");
  assert.equal(f.model.doStreamCalls.length, 0);
});
