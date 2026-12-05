import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { MemoryObjectStore } from "../src/infra/storage/object-store";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { blobKey } from "../src/modules/tutoring/shared-originals";
import { backfillTitles, TITLE_RULE_VERSION } from "../src/tools/title-backfill";
import { testDatabase } from "./support/database";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==";
const SHA = createHash("sha256").update(Buffer.from(PNG, "base64")).digest("hex");
const OWNER = "ruoyu:student:a";
const USAGE = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

async function fixture(t: TestContext) {
  const db = await testDatabase(t);
  const store = new MemoryObjectStore();
  await store.put(blobKey(OWNER, SHA), Buffer.from(PNG, "base64"), "image/png");
  const seed = async (n: number, title: string, messages: [string, string, string | null][], extra: { deleted?: number; revision?: number } = {}) => {
    await db.run("INSERT INTO agent_conversations(id,owner_id,title,created_at,updated_at,revision,deleted_at) VALUES($1,$2,$3,100,200,$4,$5)", [id(n), OWNER, title, extra.revision ?? 1, extra.deleted ?? null]);
    for (const [position, [role, content, image]] of messages.entries())
    {
      await db.run("INSERT INTO agent_messages(conversation_id,position,role,content,image) VALUES($1,$2,$3,$4,$5)", [id(n), position, role, content, image]);
      await db.run("INSERT INTO agent_import_ledger(source,table_name,row_key,row_hash,imported_at) VALUES('agent','agent_messages',$1,'h',1)", [`${id(n)}/${position}`]);
    }
    // The import's ledger is the manifest.
    await db.run("INSERT INTO agent_import_ledger(source,table_name,row_key,row_hash,imported_at) VALUES('agent','agent_conversations',$1,'h',1)", [id(n)]);
  };
  // 1: captioned; 2: cleared, photo only; 3: no established topic; 4: unfinished first turn.
  await seed(1, "解方程 x+1=3", [["user", "解方程 x+1=3", null], ["assistant", "x=2", null]]);
  await seed(2, "图片提问", [["user", "", `blob:image/png:${SHA}`], ["assistant", "这是勾股定理", null]], { deleted: 300 });
  await seed(3, "新对话", [["user", "嗯", null], ["assistant", "请说说你的问题", null]]);
  await seed(4, "图片提问", [["user", "这题", `blob:image/png:${SHA}`]], { revision: 0 });
  let failModel = false;
  const model = new MockLanguageModelV4({ doGenerate: async ({ prompt }) => {
    if (failModel) throw new Error("synthetic provider outage");
    const text = JSON.stringify(prompt);
    const title = text.includes("x+1=3") ? "一元一次方程求解" : text.includes("勾股定理") ? "勾股定理" : text.includes("这题") ? "看图解题" : null;
    return { content: [{ type: "text", text: JSON.stringify({ title }) }], finishReason: { unified: "stop", raw: undefined }, usage: USAGE, warnings: [] };
  } });
  const run = (maxCalls?: number) => backfillTitles({ db, store, model, maxCalls });
  return { db, store, model, run, setModelFailing: (value: boolean) => { failModel = value; } };
}

const rows = (db: Awaited<ReturnType<typeof testDatabase>>) =>
  db.query<{ id: string; title: string; updated_at: number; created_at: number; revision: number; deleted_at: number | null }>("SELECT id,title,created_at,updated_at,revision,deleted_at FROM agent_conversations ORDER BY id");

test("every migrated conversation gets its own result; only the title changes, cleared ones stay hidden", async (t) => {
  const f = await fixture(t);
  const before = await rows(f.db);
  const report = await f.run();
  assert.equal(report.complete, true, JSON.stringify(report.retry));
  assert.deepEqual(report.counts, { generated: 3, fallback: 1, failed: 0, pending: 0 });
  assert.equal(report.manifest, 4);
  const after = await rows(f.db);
  assert.deepEqual(after.map((row) => row.title), ["一元一次方程求解", "勾股定理", "新对话", "看图解题"]);
  // Times, revision, order and deletion are unchanged.
  assert.deepEqual(after.map(({ title: _t, ...rest }) => rest), before.map(({ title: _t, ...rest }) => rest));
  // The photo-only conversation was named from its photo, which the model received.
  const photoCall = f.model.doGenerateCalls.find((call) => JSON.stringify(call.prompt).includes("勾股定理"))!;
  assert.ok(JSON.stringify(photoCall.prompt).includes('"type":"file"'));
  // Results align with the manifest ID by ID and record the rule version.
  const results = await f.db.query<{ conversation_id: string; status: string; rule_version: string }>("SELECT conversation_id,status,rule_version FROM agent_title_backfill ORDER BY conversation_id");
  assert.deepEqual(results.map((row) => [row.conversation_id, row.status]), [[id(1), "generated"], [id(2), "generated"], [id(3), "fallback"], [id(4), "generated"]]);
  assert.ok(results.every((row) => row.rule_version === TITLE_RULE_VERSION));
  // The cleared conversation has its new title in the database but stays invisible to the student.
  const conversations = await new ConversationRepository(f.db, f.store).init();
  t.after(() => conversations.executions.shutdown());
  assert.ok(!(await conversations.list(OWNER, true)).some((c) => c.id === id(2)));
  await assert.rejects(conversations.detail(OWNER, id(2)), { code: "CONVERSATION_NOT_FOUND" });
  // A finished backfill makes no further model calls.
  const calls = f.model.doGenerateCalls.length;
  assert.equal((await f.run()).attempted, 0);
  assert.equal(f.model.doGenerateCalls.length, calls);
});

test("unavailable images or model keep the old title and are retried alone by the next run", async (t) => {
  const f = await fixture(t);
  const get = f.store.get.bind(f.store);
  f.store.get = async () => { throw new Error("synthetic store outage"); };
  const first = await f.run();
  assert.equal(first.complete, false);
  assert.deepEqual(first.counts, { generated: 1, fallback: 1, failed: 2, pending: 0 });
  assert.deepEqual(first.retry.map((r) => [r.conversationId, r.status, r.errorCode]), [[id(2), "failed", "IMAGE_STORE_UNAVAILABLE"], [id(4), "failed", "IMAGE_STORE_UNAVAILABLE"]]);
  assert.deepEqual((await rows(f.db)).map((row) => row.title), ["一元一次方程求解", "图片提问", "新对话", "图片提问"]);
  // The store is back but the model is down: still failed, title kept.
  f.store.get = get;
  f.setModelFailing(true);
  const second = await f.run();
  assert.deepEqual(second.retry.map((r) => r.errorCode), ["MODEL_UNAVAILABLE", "MODEL_UNAVAILABLE"]);
  assert.equal((await rows(f.db))[1].title, "图片提问");
  // Both recover: only the two failed IDs are attempted.
  f.setModelFailing(false);
  const calls = f.model.doGenerateCalls.length;
  const third = await f.run();
  assert.equal(third.attempted, 2);
  assert.equal(f.model.doGenerateCalls.length - calls, 2);
  assert.equal(third.complete, true);
  assert.deepEqual((await f.db.query<{ attempts: number }>("SELECT attempts FROM agent_title_backfill ORDER BY conversation_id")).map((r) => r.attempts), [1, 3, 1, 3]);
});

test("a call budget leaves the rest pending, and a run of failures stops early", async (t) => {
  const f = await fixture(t);
  const limited = await f.run(2);
  assert.equal(limited.attempted, 2);
  assert.equal(limited.counts.pending, 2);
  assert.deepEqual(limited.retry.map((r) => r.status), ["pending", "pending"]);
  f.setModelFailing(true);
  await f.db.run("DELETE FROM agent_title_backfill");
  const outage = await f.run();
  // Stopped after three consecutive failures instead of burning through the manifest.
  assert.equal(outage.attempted, 3);
  assert.equal(outage.counts.failed + outage.counts.pending + outage.counts.fallback, 4);
});

test("a title changed meanwhile is kept, unreadable photos are skipped, and an older rule version is redone", async (t) => {
  const f = await fixture(t);
  // A corrupt-but-matching object: hashes to its key, but is not a decodable image.
  const junk = Buffer.from("not an image");
  const junkSha = createHash("sha256").update(junk).digest("hex");
  await f.store.put(blobKey(OWNER, junkSha), junk, "image/png");
  await f.db.run("UPDATE agent_messages SET image=$1 WHERE conversation_id=$2 AND position=0", [`blob:image/png:${junkSha}`, id(4)]);
  // The student finishes the imported unfinished turn while the model is answering.
  const generate = f.model.doGenerate.bind(f.model);
  (f.model as { doGenerate: typeof generate }).doGenerate = async (options) => {
    if (JSON.stringify(options.prompt).includes("x+1=3")) await f.db.run("UPDATE agent_conversations SET title='现场标题' WHERE id=$1", [id(1)]);
    return generate(options);
  };
  const report = await f.run();
  assert.equal(report.complete, true, JSON.stringify(report.retry));
  const titles = (await rows(f.db)).map((row) => row.title);
  assert.equal(titles[0], "现场标题");
  // The unreadable photo was dropped; the caption still names the turn.
  assert.equal(titles[3], "看图解题");
  const results = await f.db.query<{ status: string; error_code: string | null }>("SELECT status,error_code FROM agent_title_backfill ORDER BY conversation_id");
  assert.deepEqual([results[0].status, results[0].error_code], ["fallback", "TITLE_CHANGED"]);
  // Results from an earlier rule version count as pending and are redone.
  await f.db.run("UPDATE agent_title_backfill SET rule_version='old' WHERE conversation_id=$1", [id(3)]);
  const stale = await f.run(1);
  assert.equal(stale.attempted, 1);
  assert.equal(stale.complete, true);
});

test("permanent problems never block completion: missing photos, bad meta, deleted conversations, unusable output", async (t) => {
  const f = await fixture(t);
  // The photo-only cleared conversation's object is gone, and its reply is the only evidence left.
  f.store.objects.clear();
  // Malformed recognized-statement meta on the captioned conversation.
  await f.db.run("UPDATE agent_messages SET meta='{\"problems\":{}}' WHERE conversation_id=$1 AND position=0", [id(1)]);
  await f.db.run("UPDATE agent_messages SET meta='not json' WHERE conversation_id=$1 AND position=1", [id(1)]);
  // A conversation removed from the target after the import.
  await f.db.run("INSERT INTO agent_import_ledger(source,table_name,row_key,row_hash,imported_at) VALUES('agent','agent_conversations','00000000-0000-4000-8000-0000000000ff','h',1)");
  // The model answers unusably for conversation 3 every time.
  const generate = f.model.doGenerate.bind(f.model);
  (f.model as { doGenerate: typeof generate }).doGenerate = async (options) =>
    JSON.stringify(options.prompt).includes("请说说你的问题")
      ? { content: [{ type: "text", text: "not json" }], finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } }, warnings: [] }
      : generate(options);
  const first = await f.run();
  assert.deepEqual(first.missing, ["00000000-0000-4000-8000-0000000000ff"]);
  assert.deepEqual(first.retry.map((r) => [r.conversationId, r.errorCode]), [[id(3), "INVALID_OUTPUT"]]);
  // Titled from the reply and caption without the missing photo.
  assert.deepEqual((await rows(f.db)).map((row) => row.title), ["一元一次方程求解", "勾股定理", "新对话", "看图解题"]);
  await f.run();
  const third = await f.run();
  // After three unusable answers the title stays, and the backfill is complete.
  assert.equal(third.complete, true, JSON.stringify(third.retry));
  assert.deepEqual(await f.db.one("SELECT status,error_code,attempts FROM agent_title_backfill WHERE conversation_id=$1", [id(3)]), { status: "fallback", error_code: "INVALID_OUTPUT", attempts: 3 });
});

test("earlier failures are retried after new work, and only outages stop a run", async (t) => {
  const f = await fixture(t);
  f.setModelFailing(true);
  assert.equal((await f.run()).modelCalls, 3);
  f.setModelFailing(false);
  // Budget of one call: the one never attempted goes first, before the failures.
  const next = await f.run(1);
  assert.equal(next.modelCalls, 1);
  assert.equal((await f.db.one<{ status: string }>("SELECT status FROM agent_title_backfill WHERE conversation_id=$1", [id(4)]))!.status, "generated");
});

test("the model gets a live turn's evidence, outages do not count as unusable answers, and runs do not overlap", async (t) => {
  const f = await fixture(t);
  // A recognized statement on the photo-only cleared conversation, and a second, unreadable photo.
  await f.db.run("UPDATE agent_messages SET meta=$1 WHERE conversation_id=$2 AND position=0", [JSON.stringify({ problems: [{ statement: "直角三角形斜边长度" }] }), id(2)]);
  await f.db.run("INSERT INTO agent_messages(conversation_id,position,role,content,image) VALUES($1,2,'user','',$2)", [id(2), "original:4f2b8f6c-7d1e-4a51-9d4e-2b6f0c1a9e33"]);
  // Two outages, then an unusable answer before the model ever answered usably:
  // still failed, and nothing counts against the turns yet.
  f.setModelFailing(true);
  await f.run();
  await f.run();
  f.setModelFailing(false);
  const generate = f.model.doGenerate.bind(f.model);
  let unusable = true;
  (f.model as { doGenerate: typeof generate }).doGenerate = async (options) =>
    unusable ? { content: [{ type: "text", text: "not json" }], finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } }, warnings: [] } : generate(options);
  await f.run();
  assert.deepEqual((await f.db.query<{ status: string; invalid_outputs: number }>("SELECT status,invalid_outputs FROM agent_title_backfill WHERE conversation_id IN ($1,$2) ORDER BY conversation_id", [id(1), id(2)])).map((r) => [r.status, r.invalid_outputs]), [["failed", 0], ["failed", 0]]);
  unusable = false;
  const calls = f.model.doGenerateCalls.length;
  await f.run();
  // The photo conversation's prompt holds its statement, its reply and the one photo actually attached.
  const prompt = JSON.stringify(f.model.doGenerateCalls.slice(calls).find((call) => JSON.stringify(call.prompt).includes("勾股定理"))!.prompt);
  assert.ok(prompt.includes("直角三角形斜边长度"), "statement sent");
  assert.ok(prompt.includes('\\"imageCount\\":1'), "count of attached photos");
  // A second run while one holds the lease is refused.
  await f.db.run("INSERT INTO agent_title_backfill_lease(id,holder,expires_at) VALUES(1,'other',$1) ON CONFLICT(id) DO UPDATE SET holder='other',expires_at=$1", [Date.now() + 60_000]);
  await assert.rejects(f.run(), /another title backfill is running/);
});

test("a live title written between runs is kept; configuration errors stop the run and refusals settle only once the model has answered", async (t) => {
  const f = await fixture(t);
  // First run cannot reach the model: every conversation's baseline is recorded.
  f.setModelFailing(true);
  await f.run();
  // Between runs the student finishes the unfinished turn and the service writes its title.
  await f.db.run("UPDATE agent_conversations SET title='现场标题' WHERE id=$1", [id(4)]);
  f.setModelFailing(false);
  await f.run();
  assert.equal((await f.db.one<{ title: string }>("SELECT title FROM agent_conversations WHERE id=$1", [id(4)]))!.title, "现场标题");
  assert.deepEqual(await f.db.one("SELECT status,error_code FROM agent_title_backfill WHERE conversation_id=$1", [id(4)]), { status: "fallback", error_code: "TITLE_CHANGED" });

  // Under a new rule version nothing has been titled yet.
  await f.db.run("UPDATE agent_title_backfill SET status='failed',rule_version='old'");
  const { APICallError } = await import("ai");
  const generate = f.model.doGenerate.bind(f.model);
  let fail: { statusCode: number } | null = { statusCode: 401 };
  (f.model as { doGenerate: typeof generate }).doGenerate = async (options) => {
    if (fail) throw new APICallError({ message: "no", url: "http://x", requestBodyValues: {}, statusCode: fail.statusCode, isRetryable: false });
    return generate(options);
  };
  // A bad key is an outage: the run stops after three and nothing gives up.
  const badKey = await f.run();
  assert.equal(badKey.modelCalls, 3);
  assert.deepEqual(badKey.retry.filter((r) => r.status === "failed").map((r) => r.errorCode), ["MODEL_UNAVAILABLE", "MODEL_UNAVAILABLE", "MODEL_UNAVAILABLE"]);
  // Refusals before the model has answered at all may be configuration too.
  fail = { statusCode: 400 };
  await f.run();
  assert.deepEqual((await f.db.query<{ invalid_outputs: number }>("SELECT invalid_outputs FROM agent_title_backfill")).map((r) => r.invalid_outputs), [0, 0, 0, 0]);
  // Once the model answers, a turn it keeps refusing settles after three refusals.
  fail = null;
  await f.run(1);
  fail = { statusCode: 400 };
  await f.run();
  await f.run();
  const last = await f.run();
  assert.equal(last.complete, true, JSON.stringify(last.retry));
  assert.ok((await f.db.query<{ error_code: string }>("SELECT error_code FROM agent_title_backfill WHERE status='fallback'")).some((r) => r.error_code === "MODEL_REJECTED"));
});

test("a first turn finished live before the backfill first ran keeps its title", async (t) => {
  const f = await fixture(t);
  // Conversation 4 was imported unfinished; the student finished it live and the service titled it.
  await f.db.run("INSERT INTO agent_messages(conversation_id,position,role,content) VALUES($1,1,'assistant','这是一道几何题')", [id(4)]);
  await f.db.run("UPDATE agent_conversations SET title='现场标题' WHERE id=$1", [id(4)]);
  // And a baseline row removed by hand is recreated, not taken for a deletion.
  const report = await f.run();
  assert.deepEqual(report.missing, []);
  assert.equal((await f.db.one<{ title: string }>("SELECT title FROM agent_conversations WHERE id=$1", [id(4)]))!.title, "现场标题");
  assert.deepEqual(await f.db.one("SELECT status,error_code FROM agent_title_backfill WHERE conversation_id=$1", [id(4)]), { status: "fallback", error_code: "TITLE_CHANGED" });
  await f.db.run("UPDATE agent_title_backfill SET rule_version='old'");
  await f.db.run("DELETE FROM agent_title_backfill WHERE conversation_id=$1", [id(1)]);
  assert.deepEqual((await f.run()).missing, []);
  assert.equal((await f.db.one<{ status: string }>("SELECT status FROM agent_title_backfill WHERE conversation_id=$1", [id(1)]))!.status, "generated");
});

test("recognized statements alone are enough to ask the model", async (t) => {
  const f = await fixture(t);
  // An unfinished photo turn whose photo is held by Ruoyu, but whose statement was recognized.
  await f.db.run("UPDATE agent_messages SET image='original:4f2b8f6c-7d1e-4a51-9d4e-2b6f0c1a9e33', content='', meta=$1 WHERE conversation_id=$2 AND role='user'", [JSON.stringify({ problems: [{ statement: "求二次函数顶点坐标" }] }), id(4)]);
  const calls = f.model.doGenerateCalls.length;
  await f.run();
  assert.ok(f.model.doGenerateCalls.slice(calls).some((call) => JSON.stringify(call.prompt).includes("求二次函数顶点坐标")));
});

test("a turn with nothing to name is no proof the model works, and a title changed since the baseline costs no call", async (t) => {
  const f = await fixture(t);
  // Conversation 3 has nothing to name once its caption and reply are gone.
  await f.db.run("UPDATE agent_messages SET content='',role='user' WHERE conversation_id=$1", [id(3)]);
  const { APICallError } = await import("ai");
  (f.model as { doGenerate: unknown }).doGenerate = async () => {
    throw new APICallError({ message: "bad parameter", url: "http://x", requestBodyValues: {}, statusCode: 400, isRetryable: false });
  };
  for (let run = 0; run < 4; run++) await f.run();
  // The model never answered: no conversation gave up on a refusal.
  assert.deepEqual((await f.db.query<{ status: string; error_code: string; invalid_outputs: number }>("SELECT status,error_code,invalid_outputs FROM agent_title_backfill ORDER BY conversation_id")).map((r) => `${r.status}/${r.error_code}/${r.invalid_outputs}`), ["failed/MODEL_REJECTED/0", "failed/MODEL_REJECTED/0", "fallback/NO_EVIDENCE/0", "failed/MODEL_REJECTED/0"]);
  // Retitled by something else since the baseline: settled without a model call.
  await f.db.run("UPDATE agent_conversations SET title='管理员改的' WHERE id=$1", [id(1)]);
  const calls = f.model.doGenerateCalls.length;
  await f.run(1);
  assert.deepEqual(await f.db.one("SELECT status,error_code FROM agent_title_backfill WHERE conversation_id=$1", [id(1)]), { status: "fallback", error_code: "TITLE_CHANGED" });
  assert.equal(f.model.doGenerateCalls.length - calls, 0);
});

test("a model that never answers in the expected form stops the run without settling anything", async (t) => {
  const f = await fixture(t);
  (f.model as { doGenerate: unknown }).doGenerate = async () => ({ content: [{ type: "text", text: "```json\n{\"title\":\"x\"}\n```" }], finishReason: { unified: "stop", raw: undefined }, usage: USAGE, warnings: [] });
  for (let run = 0; run < 4; run++) assert.equal((await f.run()).modelCalls, 3);
  assert.deepEqual((await f.db.query<{ status: string }>("SELECT DISTINCT status FROM agent_title_backfill WHERE error_code='INVALID_OUTPUT'")).map((r) => r.status), ["failed"]);
});

test("a refused photo request is asked again from the turn's words alone", async (t) => {
  const f = await fixture(t);
  const { APICallError } = await import("ai");
  const generate = f.model.doGenerate.bind(f.model);
  (f.model as { doGenerate: typeof generate }).doGenerate = async (options) => {
    if (JSON.stringify(options.prompt).includes('"type":"file"'))
      throw new APICallError({ message: "image not supported", url: "http://x", requestBodyValues: {}, statusCode: 400, isRetryable: false });
    return generate(options);
  };
  const report = await f.run();
  // The photo-only cleared conversation is named from the tutor's reply.
  assert.equal((await f.db.one<{ title: string }>("SELECT title FROM agent_conversations WHERE id=$1", [id(2)]))!.title, "勾股定理");
  assert.equal(report.counts.failed, 0);
});

test("a first turn finished live whose naming failed is still titled", async (t) => {
  const f = await fixture(t);
  // Conversation 4 was finished live, but live naming failed: its provisional title stays.
  await f.db.run("INSERT INTO agent_messages(conversation_id,position,role,content) VALUES($1,1,'assistant','这是一道几何题')", [id(4)]);
  await f.db.run("UPDATE agent_conversations SET title='这题' WHERE id=$1", [id(4)]);
  await f.run();
  assert.equal((await f.db.one<{ title: string }>("SELECT title FROM agent_conversations WHERE id=$1", [id(4)]))!.title, "看图解题");
});

test("a refused photo request with no call left for the words alone is not held against the turn", async (t) => {
  const f = await fixture(t);
  const { APICallError } = await import("ai");
  const generate = f.model.doGenerate.bind(f.model);
  (f.model as { doGenerate: typeof generate }).doGenerate = async (options) => {
    if (JSON.stringify(options.prompt).includes('"type":"file"'))
      throw new APICallError({ message: "image not supported", url: "http://x", requestBodyValues: {}, statusCode: 400, isRetryable: false });
    return generate(options);
  };
  // Conversation 1 answers first (the model works); conversation 2's photo request is the last call.
  await f.run(2);
  assert.deepEqual(await f.db.one("SELECT status,error_code,invalid_outputs FROM agent_title_backfill WHERE conversation_id=$1", [id(2)]), { status: "failed", error_code: "CALL_BUDGET", invalid_outputs: 0 });
});

test("a title that comes back too long is shortened, and the shortening request counts against --max-calls", async (t) => {
  const f = await fixture(t);
  const long = "一元一次方程".repeat(15);
  let shortened = "一元一次方程求解";
  const model = new MockLanguageModelV4({ doGenerate: async (options) => {
    const prompt = JSON.stringify(options.prompt);
    if (!prompt.includes("Shorten this conversation title") && !prompt.includes("x+1=3"))
      return f.model.doGenerate(options);
    const title = prompt.includes("Shorten this conversation title") ? shortened : long;
    return { content: [{ type: "text", text: JSON.stringify({ title }) }], finishReason: { unified: "stop", raw: undefined }, usage: USAGE, warnings: [] };
  } });
  const run = (maxCalls?: number) => backfillTitles({ db: f.db, store: f.store, model, maxCalls });
  // One call left: the first request is made, the shortening one is not.
  const tight = await run(1);
  assert.equal(tight.modelCalls, 1);
  assert.deepEqual(await f.db.one("SELECT status,error_code,invalid_outputs FROM agent_title_backfill WHERE conversation_id=$1", [id(1)]), { status: "failed", error_code: "CALL_BUDGET", invalid_outputs: 0 });
  assert.equal((await f.db.one<{ title: string }>("SELECT title FROM agent_conversations WHERE id=$1", [id(1)]))!.title, "解方程 x+1=3");
  const report = await run();
  assert.equal(report.complete, true, JSON.stringify(report.retry));
  assert.equal((await f.db.one<{ title: string }>("SELECT title FROM agent_conversations WHERE id=$1", [id(1)]))!.title, "一元一次方程求解");
  // Two requests for that conversation, and no output cap below the deployment's.
  const own = model.doGenerateCalls.filter((call) => JSON.stringify(call.prompt).includes("x+1=3") || JSON.stringify(call.prompt).includes("Shorten"));
  assert.equal(own.length, 3);
  assert.ok(model.doGenerateCalls.every((call) => call.maxOutputTokens === undefined));
  // Still too long after shortening: an unusable answer, retried like one.
  shortened = "长".repeat(81);
  await f.db.run("DELETE FROM agent_title_backfill");
  await f.db.run("UPDATE agent_conversations SET title='解方程 x+1=3' WHERE id=$1", [id(1)]);
  await run();
  assert.deepEqual(await f.db.one("SELECT status,error_code FROM agent_title_backfill WHERE conversation_id=$1", [id(1)]), { status: "failed", error_code: "INVALID_OUTPUT" });
});
