import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { MemoryObjectStore } from "../src/infra/storage/object-store";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { blobKey } from "../src/modules/tutoring/shared-originals";
import { importSqlite } from "../src/tools/sqlite-import";
import { rejectInserts, testDatabase } from "./support/database";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==";
const PNG2 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC";
const IMAGE = `data:image/png;base64,${PNG}`;
const sha = (base64: string) => createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");
const OWNER = "ruoyu:student:a";
const SECRET = "学生原文-不应出现在报告里";

// The SQLite schema of the last SQLite release, before its additive columns.
function legacy(path: string, options: { early?: boolean } = {}) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE agent_conversations (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0
      ${options.early ? "" : ", deleted_at INTEGER"});
    CREATE TABLE agent_messages (conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
      position INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, image TEXT
      ${options.early ? "" : ", meta TEXT"}, PRIMARY KEY(conversation_id,position));
    CREATE TABLE agent_executions (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      status TEXT NOT NULL, request TEXT NOT NULL, base_revision INTEGER NOT NULL, answer TEXT NOT NULL DEFAULT '',
      error_code TEXT, process_key TEXT NOT NULL, updated_at INTEGER NOT NULL, start_order INTEGER NOT NULL);
    CREATE TABLE agent_durable_commits (conversation_id TEXT NOT NULL, seq INTEGER NOT NULL,
      format INTEGER NOT NULL CHECK(format=1), writes TEXT NOT NULL, PRIMARY KEY(conversation_id,seq));
    CREATE TABLE agent_memories (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, content TEXT NOT NULL, kind TEXT NOT NULL,
      provenance TEXT NOT NULL DEFAULT 'conversation', status TEXT NOT NULL DEFAULT 'active',
      source_conversation_id TEXT, source_position INTEGER, source_quote TEXT, version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);
    CREATE TABLE agent_memory_sources (owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL, position INTEGER NOT NULL,
      processed_at INTEGER NOT NULL, PRIMARY KEY(owner_id,conversation_id,position));
    CREATE TABLE agent_memory_revisions (owner_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
    CREATE TABLE agent_question_assets (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      source_position INTEGER NOT NULL, descriptor TEXT NOT NULL, image TEXT NOT NULL);
    CREATE TABLE agent_question_drafts (execution_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL, state TEXT NOT NULL);
    CREATE TABLE agent_question_jobs (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL, position INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
      error_code TEXT, updated_at INTEGER NOT NULL, result TEXT, UNIQUE(conversation_id,position));
    CREATE TABLE llm_calls(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, operation TEXT NOT NULL, model_id TEXT NOT NULL,
      model TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL, error TEXT NOT NULL, attempt INTEGER NOT NULL,
      first_output_ms INTEGER, duration_ms INTEGER NOT NULL, input_tokens INTEGER, output_tokens INTEGER);
    CREATE TABLE llm_model_settings(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL);
    CREATE TABLE llm_daily_usage (id INTEGER PRIMARY KEY CHECK(id=1), day TEXT NOT NULL, calls INTEGER NOT NULL);
  `);
  return db;
}

const conversation = (db: DatabaseSync, id: string, messages: [string, string, string | null][], extra: { deleted?: number; owner?: string } = {}) => {
  db.prepare(`INSERT INTO agent_conversations(id,owner_id,title,created_at,updated_at,revision${extra.deleted ? ",deleted_at" : ""}) VALUES(?,?,?,?,?,?${extra.deleted ? ",?" : ""})`)
    .run(...([id, extra.owner ?? OWNER, "标题", 1000, 2000, Math.ceil(messages.length / 2), ...(extra.deleted ? [extra.deleted] : [])] as never[]));
  messages.forEach(([role, content, image], position) =>
    db.prepare("INSERT INTO agent_messages(conversation_id,position,role,content,image) VALUES(?,?,?,?,?)").run(id, position, role, content, image));
};

const ID = { text: "00000000-0000-4000-8000-000000000001", image: "00000000-0000-4000-8000-000000000002", cleared: "00000000-0000-4000-8000-000000000003" };

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "ai-tutor-import-test-"));
  // The current database only has a text conversation...
  const current = legacy(join(directory, "agent.sqlite"), { early: true });
  conversation(current, ID.text, [["user", `${SECRET} 1+1`, null], ["assistant", "2", null]]);
  current.prepare("INSERT INTO llm_calls(at,operation,model_id,model,mode,status,error,attempt,duration_ms) VALUES(1,'chat','m','m','stream','ok','',1,10)").run();
  current.prepare("INSERT INTO llm_model_settings VALUES(1,'{\"order\":[\"m\"]}',5,'admin')").run();
  current.prepare("INSERT INTO llm_daily_usage VALUES(1,'2026-12-01',3)").run();
  // ...the old learning database alone has conversations with images and cleared messages,
  // plus account and learning-module tables that are archived, not imported.
  const old = legacy(join(directory, "learning.sqlite"));
  conversation(old, ID.image, [["user", `${SECRET} 看图`, IMAGE], ["assistant", "答", null], ["user", "原图", "original:4f2b8f6c-7d1e-4a51-9d4e-2b6f0c1a9e33"], ["assistant", "答2", null]]);
  conversation(old, ID.cleared, [["user", "已清空", PNG2], ["assistant", "答", null]], { deleted: 3000 });
  old.prepare("INSERT INTO agent_executions VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("e1", OWNER, ID.image, "completed", JSON.stringify({ messages: [{ role: "user", content: SECRET, image: IMAGE }] }), 0, "答", null, "p", 2000, 1);
  old.prepare("INSERT INTO agent_durable_commits VALUES(?,?,?,?)").run(ID.image, 1, 1, JSON.stringify({ version: 1, originalIds: ["4f2b8f6c-7d1e-4a51-9d4e-2b6f0c1a9e33"], writes: [{ op: "append", value: [{ type: "image", mimeType: "image/PNG", data: PNG }, { type: "image", mimeType: "image/png", data: "original:4f2b8f6c-7d1e-4a51-9d4e-2b6f0c1a9e33" }] }] }));
  old.prepare("INSERT INTO agent_question_assets VALUES(?,?,?,?,?,?)").run("a1", OWNER, ID.image, 0, "{}", `data:image/png;base64,${PNG2}`);
  old.prepare("INSERT INTO agent_question_drafts VALUES(?,?,?,?)").run("e1", OWNER, ID.image, JSON.stringify({ meta: {}, assets: [{ id: "a1", image: PNG2 }] }));
  // A completed organizer job of the SQLite release exported its images inline.
  old.prepare("INSERT INTO agent_question_jobs(id,owner_id,conversation_id,position,status,updated_at,result) VALUES(?,?,?,?,?,?,?)").run("j1", OWNER, ID.image, 0, "completed", 2000, JSON.stringify({ version: 1, conversationId: ID.image, events: [], assets: [{ id: "a1", image: `data:image/png;base64,${PNG2}` }], sources: [{ position: 0, content: "看图", image: IMAGE }] }));
  old.prepare("INSERT INTO agent_memories(id,owner_id,content,kind,source_conversation_id,source_position,source_quote,updated_at) VALUES(?,?,?,?,?,?,?,?)").run("m1", OWNER, "记忆", "fact", ID.image, 0, "看图", 2000);
  old.prepare("INSERT INTO agent_memory_sources VALUES(?,?,?,?)").run(OWNER, ID.image, 0, 2000);
  old.prepare("INSERT INTO agent_memory_revisions VALUES(?,?)").run(OWNER, 2);
  old.exec(`CREATE TABLE auth_users (id TEXT, name TEXT); INSERT INTO auth_users VALUES('u','n');
    CREATE TABLE mistakes (id TEXT); INSERT INTO mistakes VALUES('x'),('y');`);
  // Left open on purpose: the snapshot must include what sits committed in the WAL.
  t.after(() => {
    current.close();
    old.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const db = await testDatabase(t);
  const store = new MemoryObjectStore();
  const sources = [{ label: "agent", path: join(directory, "agent.sqlite") }, { label: "learning", path: join(directory, "learning.sqlite") }];
  const run = (dryRun = false) => importSqlite({ db, store, sources, dryRun });
  return { db, store, current, old, run, directory };
}

const inline = async (db: Awaited<ReturnType<typeof testDatabase>>) => {
  const columns = await db.query<{ table_name: string; column_name: string }>("SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public' AND data_type='text'");
  for (const { table_name, column_name } of columns)
    if (await db.one(`SELECT 1 FROM "${table_name}" WHERE "${column_name}" LIKE '%iVBORw0KGgo%' LIMIT 1`)) return `${table_name}.${column_name}`;
  return undefined;
};

test("imports every source with images by reference, archives retired tables and keeps soft deletes", async (t) => {
  const f = await fixture(t);
  // Early databases can have saved messages but no revision column.
  f.old.exec("ALTER TABLE agent_conversations DROP COLUMN revision");
  const report = await f.run();
  assert.equal(report.ok, true, JSON.stringify(report.discrepancies));
  const tables = (label: string) => Object.fromEntries(report.sources.find((s) => s.label === label)!.tables.map((table) => [table.table, table]));
  assert.deepEqual([tables("learning").auth_users.status, tables("learning").auth_users.rows], ["archived", 1]);
  assert.deepEqual([tables("learning").mistakes.status, tables("learning").mistakes.rows], ["archived", 2]);
  // The daily quota was removed: its old counters are archived with the source, not imported.
  assert.deepEqual([tables("agent").llm_daily_usage.status, tables("agent").llm_daily_usage.rows], ["archived", 1]);
  assert.equal((await f.db.one<{ n: number }>("SELECT count(*)::int AS n FROM llm_daily_usage"))!.n, 0);
  assert.equal(tables("learning").agent_messages.inserted, 6);
  assert.equal(tables("agent").agent_messages.inserted, 2);
  assert.equal(tables("agent").agent_messages.targetRows, 8);
  // Rows, IDs and order match; images are references whose objects read back exactly.
  assert.deepEqual((await f.db.query<{ id: string }>("SELECT id FROM agent_conversations ORDER BY id")).map((row) => row.id), [ID.text, ID.image, ID.cleared]);
  assert.equal(await inline(f.db), undefined);
  assert.equal(report.images.verified, 2);
  assert.deepEqual([...f.store.objects.keys()].sort(), [blobKey(OWNER, sha(PNG)), blobKey(OWNER, sha(PNG2))].sort());
  assert.equal(report.reconciliation.mismatchedConversations, 0);
  const conversations = await new ConversationRepository(f.db, f.store).init();
  t.after(() => conversations.executions.shutdown());
  assert.deepEqual((await conversations.list(OWNER, false, true)).map(c => [c.id, c.revision]), [[ID.image, 0]]);
  assert.deepEqual((await conversations.detail(OWNER, ID.image)).messages.map((m) => m.image), [`blob:image/png:${sha(PNG)}`, undefined, "original:4f2b8f6c-7d1e-4a51-9d4e-2b6f0c1a9e33", undefined]);
  await assert.rejects(conversations.detail(OWNER, ID.cleared), { code: "CONVERSATION_NOT_FOUND" });
  const journal = (await f.db.one<{ writes: string }>("SELECT writes FROM agent_durable_commits"))!.writes;
  assert.match(journal, /^\{"version":2,"refs":\["original:4f2b8f6c/);
  // An uppercase journal media type is stored under the form the service accepts.
  assert.ok(journal.includes(`"data":"blob:image/png:${sha(PNG)}"`));
  const job = JSON.parse((await f.db.one<{ result: string }>("SELECT result FROM agent_question_jobs"))!.result);
  assert.deepEqual([job.sources[0].image, job.assets[0].image], [`blob:image/png:${sha(PNG)}`, `blob:image/png:${sha(PNG2)}`]);
  assert.match((await f.db.one<{ state: string }>("SELECT state FROM agent_question_drafts"))!.state, new RegExp(`blob:image/png:${sha(PNG2)}`));
  assert.equal((await f.db.one<{ revision: number }>("SELECT revision FROM agent_memory_revisions"))!.revision, 2);
  assert.equal((await f.db.one<{ n: number }>("SELECT count(*)::int AS n FROM llm_calls"))!.n, 1);
  // The report names tables, IDs and counts, never student text.
  assert.doesNotMatch(JSON.stringify(report), new RegExp(`${SECRET}|记忆|看图`));
});

test("repeat runs, an interrupted upload and a failed commit all resume to the same result", async (t) => {
  const f = await fixture(t);
  f.store.failNextPuts = 1;
  await assert.rejects(f.run(), /synthetic object store failure/);
  const undo = await rejectInserts(f.db, "agent_messages", `NEW.conversation_id='${ID.cleared}'`, "synthetic commit failure");
  await assert.rejects(f.run(), /synthetic commit failure/);
  // The conversation committed before the failure stays; the failed one wrote nothing.
  assert.ok(await f.db.one("SELECT 1 FROM agent_conversations WHERE id=$1", [ID.image]));
  assert.equal(await f.db.one("SELECT 1 FROM agent_conversations WHERE id=$1", [ID.cleared]), undefined);
  await undo();
  const resumed = await f.run();
  assert.equal(resumed.ok, true, JSON.stringify(resumed.discrepancies));
  const again = await f.run();
  assert.equal(again.ok, true);
  for (const source of again.sources) {
    for (const table of source.tables.filter((table) => table.status === "migrated"))
      assert.equal((table.inserted ?? 0) + (table.updated ?? 0), 0, `${source.label}.${table.table}`);
    assert.equal(source.conversations.committed, 0);
  }
  assert.equal((await f.db.one<{ n: number }>("SELECT count(*)::int AS n FROM agent_messages"))!.n, 8);
  assert.equal((await f.db.one<{ n: number }>("SELECT count(*)::int AS n FROM llm_calls"))!.n, 1);
});

test("a re-cutover merges rollback-period data into the live target and reports conversations changed on both sides", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run()).ok, true);
  // After the cutover the live service adds a turn to the text conversation and changes settings.
  await f.db.run("INSERT INTO agent_messages(conversation_id,position,role,content) VALUES($1,2,'user','新问'),($1,3,'assistant','新答')", [ID.text]);
  await f.db.run("UPDATE agent_conversations SET revision=2,updated_at=9000 WHERE id=$1", [ID.text]);
  // During a rollback the old release adds turns to both conversations and a new one.
  conversation(f.current, "00000000-0000-4000-8000-000000000004", [["user", "回滚期间", IMAGE], ["assistant", "答", null]]);
  f.current.prepare("INSERT INTO agent_messages VALUES(?,2,'user','回滚追问',NULL)").run(ID.text);
  f.current.prepare("UPDATE agent_conversations SET revision=2,updated_at=8000 WHERE id=?").run(ID.text);
  f.old.prepare("INSERT INTO agent_messages VALUES(?,4,'user','回滚追问',NULL,NULL),(?,5,'assistant','答3',NULL,NULL)").run(ID.image, ID.image);
  f.old.prepare("UPDATE agent_conversations SET revision=3,updated_at=8000 WHERE id=?").run(ID.image);
  const report = await f.run();
  assert.equal(report.ok, false);
  // Changed on both sides: reported, nothing of it overwritten.
  assert.deepEqual(report.discrepancies.map((d) => [d.kind, d.key?.split(":")[0]]), [["conflict", ID.text]]);
  assert.deepEqual((await f.db.query<{ content: string }>("SELECT content FROM agent_messages WHERE conversation_id=$1 ORDER BY position", [ID.text])).map((m) => m.content).slice(2), ["新问", "新答"]);
  // Changed only in the source: merged.
  assert.equal((await f.db.one<{ n: number }>("SELECT count(*)::int AS n FROM agent_messages WHERE conversation_id=$1", [ID.image]))!.n, 6);
  assert.equal((await f.db.one<{ revision: number }>("SELECT revision FROM agent_conversations WHERE id=$1", [ID.image]))!.revision, 3);
  assert.ok(await f.db.one("SELECT 1 FROM agent_conversations WHERE id='00000000-0000-4000-8000-000000000004'"));
});

test("undecodable images, orphans and unknown agent tables are reported and their rows held back", async (t) => {
  const f = await fixture(t);
  conversation(f.old, "00000000-0000-4000-8000-000000000005", [["user", "坏图", "data:image/png;base64,@@@"], ["assistant", "答", null]]);
  f.old.exec("PRAGMA foreign_keys=OFF");
  f.old.prepare("INSERT INTO agent_messages VALUES('missing-conversation',0,'user','孤立',NULL,NULL)").run();
  f.old.exec("CREATE TABLE agent_future (id TEXT); INSERT INTO agent_future VALUES('z');");
  // Raw base64 without a data URL prefix is still an image.
  conversation(f.old, "00000000-0000-4000-8000-000000000006", [["user", "无前缀", PNG], ["assistant", "答", null]]);
  const report = await f.run();
  assert.equal(report.ok, false);
  assert.deepEqual(report.discrepancies.map((d) => [d.kind, d.table, d.key]).sort(), [
    ["orphan", "agent_messages", "missing-conversation/0"],
    ["undecodable-image", "agent_conversations", "00000000-0000-4000-8000-000000000005"],
    ["unknown-table", "agent_future", undefined],
  ].sort());
  assert.equal(await f.db.one("SELECT 1 FROM agent_conversations WHERE id='00000000-0000-4000-8000-000000000005'"), undefined);
  assert.equal((await f.db.one<{ image: string }>("SELECT image FROM agent_messages WHERE conversation_id='00000000-0000-4000-8000-000000000006' AND position=0"))!.image, `blob:image/png:${sha(PNG)}`);
});

test("a dry run reports the same counts without writing anything", async (t) => {
  const f = await fixture(t);
  const dry = await f.run(true);
  assert.equal(dry.ok, true, JSON.stringify(dry.discrepancies));
  assert.equal(f.store.objects.size, 0);
  assert.equal((await f.db.one<{ n: number }>("SELECT count(*)::int AS n FROM agent_conversations"))!.n, 0);
  assert.equal((await f.db.one<{ n: number }>("SELECT count(*)::int AS n FROM agent_import_ledger"))!.n, 0);
  const real = await f.run();
  // The rehearsal reports the target as the run would leave it.
  const targets = (r: typeof dry) => r.sources.map((s) => s.tables.map((table) => [table.table, table.targetRows]));
  assert.deepEqual(targets(dry), targets(real));
  assert.deepEqual(dry.reconciliation, real.reconciliation);
  const counts = (r: typeof dry) => r.sources.map((s) => s.tables.map((table) => [table.table, table.inserted]));
  assert.deepEqual(counts(dry), counts(real));
});

// Against a real S3-compatible store when one is configured (CI starts MinIO).
const endpoint = process.env.TEST_S3_ENDPOINT;
test("the import writes to and verifies against a real S3-compatible store", { skip: !endpoint && "TEST_S3_ENDPOINT not set" }, async (t) => {
  const { AwsClient } = await import("aws4fetch");
  const { s3ObjectStore } = await import("../src/infra/storage/object-store");
  const bucket = `ai-tutor-import-${Date.now().toString(36)}`;
  const credentials = { accessKeyId: "minioadmin", secretAccessKey: "minioadmin" };
  const admin = new AwsClient({ ...credentials, region: "us-east-1", service: "s3" });
  assert.equal((await admin.fetch(`${endpoint}/${bucket}`, { method: "PUT" })).status, 200);
  const store = s3ObjectStore({ endpoint: endpoint!, region: "us-east-1", bucket, prefix: "import/", ...credentials });
  t.after(async () => {
    for (const key of [blobKey(OWNER, sha(PNG)), blobKey(OWNER, sha(PNG2))]) await admin.fetch(`${endpoint}/${bucket}/import/${key}`, { method: "DELETE" });
    await admin.fetch(`${endpoint}/${bucket}`, { method: "DELETE" });
  });
  const f = await fixture(t);
  const report = await importSqlite({ db: f.db, store, sources: [{ label: "learning", path: join(f.directory, "learning.sqlite") }] });
  assert.equal(report.ok, true, JSON.stringify(report.discrepancies));
  assert.equal(report.images.verified, 2);
  assert.deepEqual(Buffer.from((await store.get(blobKey(OWNER, sha(PNG))))!).toString("base64"), PNG);
});

test("re-runs after the service moves on: reused log IDs, raised counters, deleted conversations, bad JSON and foreign owners", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run()).ok, true);
  // The old release pruned its call log and reused ID 1 for a new call.
  f.current.prepare("UPDATE llm_calls SET at=99,operation='title' WHERE id=1").run();
  // The service raised the memory revision past the source's.
  await f.db.run("UPDATE agent_memory_revisions SET revision=7");
  // An operator removed a conversation the source still has, with a new turn.
  await f.db.run("DELETE FROM agent_messages WHERE conversation_id=$1", [ID.cleared]);
  await f.db.run("DELETE FROM agent_conversations WHERE id=$1", [ID.cleared]);
  f.old.prepare("INSERT INTO agent_messages VALUES(?,2,'user','后来',NULL,NULL)").run(ID.cleared);
  f.old.prepare("UPDATE agent_conversations SET revision=2,updated_at=9000 WHERE id=?").run(ID.cleared);
  // A truncated execution request, and an asset of another owner, in new conversations.
  const bad = "00000000-0000-4000-8000-000000000007", foreign = "00000000-0000-4000-8000-000000000008";
  conversation(f.old, bad, [["user", "图", `data:image/png;base64,${PNG}`]]);
  f.old.prepare("INSERT INTO agent_executions VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("e-bad", OWNER, bad, "failed", '{"messages":[', 0, "", null, "p", 1, 2);
  conversation(f.old, foreign, [["user", "题", null]]);
  f.old.prepare("INSERT INTO agent_question_assets VALUES(?,?,?,?,?,?)").run("a-foreign", "ruoyu:student:b", foreign, 0, "{}", IMAGE);
  const report = await f.run();
  // Bad JSON holds back its conversation only, found before any upload; the one
  // deleted in the target is skipped before uploading. Nothing is unreferenced.
  assert.deepEqual(report.discrepancies.map((d) => [d.kind, d.table, d.key]).sort(), [
    ["undecodable-image", "agent_conversations", bad],
  ]);
  // A row of another owner is imported, and noted without blocking the run.
  assert.deepEqual(report.warnings.map((d) => [d.kind, d.table, d.key]), [["owner-mismatch", "agent_question_assets", `${foreign}:a-foreign`]]);
  assert.equal(report.images.unreferenced, 0);
  assert.equal(await f.db.one("SELECT 1 FROM agent_conversations WHERE id=$1", [bad]), undefined);
  // The foreign asset's image is stored in its own owner's space.
  assert.ok(f.store.objects.has(blobKey("ruoyu:student:b", sha(PNG))));
  // The reused log ID is a new call, not a duplicate.
  assert.deepEqual((await f.db.query<{ operation: string }>("SELECT operation FROM llm_calls ORDER BY id")).map((r) => r.operation), ["chat", "title"]);
  // The deleted conversation stays deleted and is not reconciled as missing.
  assert.equal(await f.db.one("SELECT 1 FROM agent_conversations WHERE id=$1", [ID.cleared]), undefined);
  assert.equal(report.reconciliation.missingConversations, 0);
  assert.equal((await f.db.one<{ revision: number }>("SELECT revision FROM agent_memory_revisions"))!.revision, 7);
  // A further run changes nothing and repeats no upload of unchanged conversations,
  // and still lists the owner mismatch.
  const puts = f.store.puts;
  const again = await f.run();
  assert.equal(again.warnings.length, 1);
  // The held-back conversation fails before uploading; nothing is uploaded at all.
  assert.equal(f.store.puts - puts, 0);
  for (const source of again.sources)
    for (const table of source.tables.filter((table) => table.status === "migrated"))
      assert.equal((table.inserted ?? 0) + (table.updated ?? 0), 0, `${source.label}.${table.table}`);
});

test("legacy image text the service accepts is imported, odd JSON is reported, and big integers survive", async (t) => {
  const f = await fixture(t);
  const conv = (n: number) => `00000000-0000-4000-8000-00000000001${n}`;
  // Non-canonical base64 (spare bits set) of PNG's bytes, and an uppercase media type.
  const loose = `${PNG.slice(0, -3)}h==`;
  assert.notEqual(Buffer.from(loose, "base64").toString("base64"), loose);
  conversation(f.old, conv(1), [["user", "宽松", `data:image/png;base64,${loose}`], ["assistant", "答", null]]);
  conversation(f.old, conv(2), [["user", "大写", `data:image/PNG;base64,${PNG2}`], ["assistant", "答", null]]);
  f.old.prepare("INSERT INTO agent_durable_commits VALUES(?,?,?,?)").run(conv(2), 1, 1, `[{"op":"append","value":[{"type":"tool-call","input":{"id":12345678901234567891}},{"type":"image","mimeType":"image/png","data":"${PNG2}"}]}]`);
  // Valid JSON of an unexpected shape, and a malformed shared-original reference.
  conversation(f.old, conv(3), [["user", "空请求", null]]);
  f.old.prepare("INSERT INTO agent_executions VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("e-null", OWNER, conv(3), "failed", "null", 0, "", null, "p", 1, 3);
  conversation(f.old, conv(4), [["user", "坏引用", "original:abc"]]);
  const report = await f.run();
  assert.deepEqual(report.discrepancies.map((d) => [d.kind, d.key, d.detail]).sort(), [
    ["undecodable-image", conv(3), "unexpected JSON shape"],
    ["undecodable-image", conv(4), "malformed image reference"],
  ].sort());
  const image = async (id: string) => (await f.db.one<{ image: string }>("SELECT image FROM agent_messages WHERE conversation_id=$1 AND position=0", [id]))!.image;
  assert.equal(await image(conv(1)), `blob:image/png:${sha(PNG)}`);
  assert.equal(await image(conv(2)), `blob:image/png:${sha(PNG2)}`);
  const writes = (await f.db.one<{ writes: string }>("SELECT writes FROM agent_durable_commits WHERE conversation_id=$1", [conv(2)]))!.writes;
  assert.ok(writes.includes('"id":12345678901234567891'), writes.slice(0, 200));
  // An unchanged re-run does not count its re-uploads again.
  const again = await f.run();
  assert.equal(again.images.stored, 0);
});

test("a memory may reference a conversation of a later source, and the report hashes the source file", async (t) => {
  const f = await fixture(t);
  // The current database's memory points at a conversation only the learning database has.
  f.current.prepare("INSERT INTO agent_memories(id,owner_id,content,kind,source_conversation_id,source_position,source_quote,updated_at) VALUES(?,?,?,?,?,?,?,?)").run("m-cross", OWNER, "跨库", "fact", ID.image, 0, "看图", 2000);
  const report = await f.run();
  assert.equal(report.ok, true, JSON.stringify(report.discrepancies));
  assert.ok(await f.db.one("SELECT 1 FROM agent_memories WHERE id='m-cross'"));
  const { createReadStream } = await import("node:fs");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(join(f.directory, "agent.sqlite"))) hash.update(chunk);
  assert.equal(report.sources[0].sourceSha256, hash.digest("hex"));
  // Distinct objects, so stored and verified agree.
  assert.equal(report.images.stored, report.images.verified);
});

test("a row the target refuses is a conflict, a read-only WAL backup is readable, and missing objects are re-uploaded", async (t) => {
  const f = await fixture(t);
  const first = await f.run();
  assert.equal(first.ok, true);
  // One shared original referenced by a message and a journal counts once.
  assert.equal(first.images.sharedOriginals, 1);
  // The bucket lost its objects (or this is another bucket): unchanged conversations
  // are uploaded again rather than skipped.
  f.store.objects.clear();
  const refill = await f.run();
  assert.equal(refill.ok, true, JSON.stringify(refill.discrepancies));
  assert.equal(f.store.objects.size, 2);
  // The re-uploads are counted and read back.
  assert.deepEqual([refill.images.stored, refill.images.verified], [2, 2]);
  // A new source job whose (conversation, position) the target already uses.
  f.old.prepare("INSERT INTO agent_question_jobs(id,owner_id,conversation_id,position,status,updated_at) VALUES('j2',?,?,2,'pending',1)").run(OWNER, ID.image);
  await f.db.run("INSERT INTO agent_question_jobs(id,owner_id,conversation_id,position,updated_at) VALUES('j-live',$1,$2,2,1)", [OWNER, ID.image]);
  // The learning backup sits in a read-only directory, in WAL mode with its WAL.
  const { chmodSync, copyFileSync, existsSync, mkdirSync } = await import("node:fs");
  const ro = join(f.directory, "ro");
  mkdirSync(ro);
  copyFileSync(join(f.directory, "learning.sqlite"), join(ro, "learning.sqlite"));
  if (existsSync(join(f.directory, "learning.sqlite-wal"))) copyFileSync(join(f.directory, "learning.sqlite-wal"), join(ro, "learning.sqlite-wal"));
  chmodSync(ro, 0o555);
  const report = await importSqlite({ db: f.db, store: f.store, sources: [{ label: "learning", path: join(ro, "learning.sqlite") }] }).finally(() => chmodSync(ro, 0o755));
  assert.deepEqual(report.discrepancies.map((d) => [d.kind, d.key?.split(":")[0], d.detail.startsWith("rejected by the target")]), [["conflict", ID.image, true]]);
  // Nothing of that conversation changed; the live job stays.
  assert.equal(await f.db.one("SELECT 1 FROM agent_question_jobs WHERE id='j2'"), undefined);
  assert.ok(await f.db.one("SELECT 1 FROM agent_question_jobs WHERE id='j-live'"));
});

test("a read-only backup that an earlier reader left a -shm beside is copied, not retried forever", async (t) => {
  const f = await fixture(t);
  const { chmodSync, copyFileSync, existsSync, mkdirSync } = await import("node:fs");
  const ro = join(f.directory, "ro");
  mkdirSync(ro);
  // A backup of many pages, its WAL already folded into the file: a small one is copied
  // in a single step, and a WAL with content is read from the WAL.
  const insert = f.current.prepare("INSERT INTO llm_calls(at,operation,model_id,model,mode,status,error,attempt,duration_ms) VALUES(?,'chat','m','m','stream','error',?,1,10)");
  for (let i = 0; i < 2000; i++) insert.run(10 + i, "x".repeat(1000));
  for (const db of [f.current, f.old]) db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const names = ["agent.sqlite", "learning.sqlite"];
  for (const name of names) {
    copyFileSync(join(f.directory, name), join(ro, name));
    if (existsSync(join(f.directory, `${name}-wal`))) copyFileSync(join(f.directory, `${name}-wal`), join(ro, `${name}-wal`));
    // An integrity check of the backup opened it read-only and left its -shm behind.
    const reader = new DatabaseSync(join(ro, name), { readOnly: true });
    assert.equal((reader.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
    reader.close();
    assert.ok(existsSync(join(ro, `${name}-shm`)));
  }
  // Mounted read-only: the files cannot be written either, the -shm included.
  const { readdirSync } = await import("node:fs");
  for (const file of readdirSync(ro)) chmodSync(join(ro, file), 0o444);
  chmodSync(ro, 0o555);
  const report = await importSqlite({ db: f.db, store: f.store, sources: names.map((name) => ({ label: name.split(".")[0], path: join(ro, name) })) }).finally(() => chmodSync(ro, 0o755));
  assert.equal(report.ok, true, JSON.stringify(report.discrepancies));
  assert.deepEqual(report.reconciliation, { missingConversations: 0, mismatchedConversations: 0 });
  // The directory writable, the files (the -shm among them) still read-only.
  chmodSync(ro, 0o755);
  const beside = await importSqlite({ db: f.db, store: f.store, sources: names.map((name) => ({ label: name.split(".")[0], path: join(ro, name) })) });
  assert.equal(beside.ok, true, JSON.stringify(beside.discrepancies));
  // The copies saw what the WAL held: the same sources read in place change nothing.
  const again = await f.run();
  assert.equal(again.ok, true, JSON.stringify(again.discrepancies));
  for (const source of again.sources) for (const table of source.tables) assert.equal(table.inserted ?? 0, 0, `${source.label} ${table.table}`);
});

test("values PostgreSQL refuses are conflicts of their rows, and log batches still report each orphan", async (t) => {
  const f = await fixture(t);
  // SQLite kept text in an integer column, and an integer beyond int4.
  f.old.prepare("INSERT INTO agent_question_jobs(id,owner_id,conversation_id,position,status,updated_at) VALUES('j-bad',?,?,'abc','pending',1)").run(OWNER, ID.image);
  f.current.prepare("INSERT INTO llm_calls(at,operation,model_id,model,mode,status,error,attempt,duration_ms) VALUES(2,'chat','m','m','stream','ok','',1,?)").run(2n ** 60n);
  // A conversation stamped beyond 2^53: PostgreSQL would take it, the service could not read it.
  f.old.prepare("INSERT INTO agent_conversations(id,owner_id,title,created_at,updated_at,revision) VALUES(?,?,?,?,?,?)").run("00000000-0000-4000-8000-000000000041", OWNER, "t", 1, 2n ** 60n, 0);
  // Many memories in one batch, one of them pointing at no conversation.
  for (let i = 0; i < 30; i++)
    f.current.prepare("INSERT INTO agent_memories(id,owner_id,content,kind,source_conversation_id,source_position,source_quote,updated_at) VALUES(?,?,?,?,?,?,?,?)").run(`mm${i}`, OWNER, "记忆", "fact", i === 7 ? "00000000-0000-4000-8000-0000000000ff" : ID.text, 0, "1+1", 2000);
  const report = await f.run();
  assert.deepEqual(report.discrepancies.map((d) => [d.kind, d.table, d.key?.split(":")[0]]).sort(), [
    ["conflict", "agent_question_jobs", ID.image],
    ["invalid-value", "llm_calls", "2"],
    ["invalid-value", "agent_conversations", "00000000-0000-4000-8000-000000000041"],
    ["orphan", "agent_memories", "mm7"],
    // Its conversation was held back by the bad job.
    ["orphan", "agent_memories", "m1"],
  ].sort());
  assert.equal((await f.db.one<{ n: number }>("SELECT count(*)::int AS n FROM agent_memories WHERE id LIKE 'mm%'"))!.n, 29);
  // Every other conversation and row is imported.
  assert.equal((await f.db.one<{ n: number }>("SELECT count(*)::int AS n FROM agent_conversations"))!.n, 2);
});

test("re-cutover keeps conversations deleted or cleared in the target, carries source deletions and checks source blob references", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run()).ok, true);
  // An operator removes the image conversation in the target (its memories go with it)...
  for (const [table, column] of [["agent_memory_sources", "conversation_id"], ["agent_memories", "source_conversation_id"], ["agent_question_drafts", "conversation_id"], ["agent_question_jobs", "conversation_id"], ["agent_question_assets", "conversation_id"], ["agent_durable_commits", "conversation_id"], ["agent_executions", "conversation_id"], ["agent_messages", "conversation_id"], ["agent_conversations", "id"]])
    await f.db.run(`DELETE FROM ${table} WHERE ${column}=$1`, [ID.image]);
  // ...and a student clears the text conversation in the new service.
  await f.db.run("UPDATE agent_conversations SET deleted_at=9000 WHERE id=$1", [ID.text]);
  // Meanwhile the old release added turns to both (one with an undecodable image).
  f.old.prepare("INSERT INTO agent_messages VALUES(?,4,'user','后来','data:image/png;base64,@@@',NULL)").run(ID.image);
  f.old.prepare("UPDATE agent_conversations SET revision=3,updated_at=9500 WHERE id=?").run(ID.image);
  f.current.prepare("INSERT INTO agent_messages VALUES(?,2,'user','后来',NULL)").run(ID.text);
  f.current.prepare("UPDATE agent_conversations SET revision=2,updated_at=9500 WHERE id=?").run(ID.text);
  const report = await f.run();
  assert.equal(report.ok, true, JSON.stringify(report.discrepancies));
  assert.equal(await f.db.one("SELECT 1 FROM agent_conversations WHERE id=$1", [ID.image]), undefined);
  assert.equal(await f.db.one("SELECT 1 FROM agent_memories WHERE id='m1'"), undefined);
  assert.deepEqual(await f.db.one("SELECT deleted_at,revision FROM agent_conversations WHERE id=$1", [ID.text]), { deleted_at: 9000, revision: 1 });
});

test("rows the source deleted after their import are deleted in the target unless the target changed them", async (t) => {
  const f = await fixture(t);
  // A fresh conversation in the learning source with a draft that the old release finishes.
  const id = "00000000-0000-4000-8000-000000000021";
  conversation(f.old, id, [["user", "草稿", null]]);
  f.old.prepare("INSERT INTO agent_question_drafts VALUES(?,?,?,?)").run("e-draft", OWNER, id, JSON.stringify({ meta: {}, assets: [] }));
  f.old.prepare("INSERT INTO agent_question_drafts VALUES(?,?,?,?)").run("e-draft2", OWNER, id, JSON.stringify({ meta: {}, assets: [] }));
  assert.equal((await f.run()).ok, true);
  f.old.prepare("DELETE FROM agent_question_drafts WHERE conversation_id=?").run(id);
  // The target changed one of them since: that one is a conflict, nothing is deleted.
  await f.db.run("UPDATE agent_question_drafts SET state='{\"meta\":{},\"assets\":[],\"x\":1}' WHERE execution_id='e-draft2'");
  const conflicted = await f.run();
  assert.deepEqual(conflicted.discrepancies.map((d) => [d.kind, d.detail]), [["conflict", "deleted in source, changed in target"]]);
  assert.equal((await f.db.one<{ n: number }>("SELECT count(*)::int AS n FROM agent_question_drafts WHERE conversation_id=$1", [id]))!.n, 2);
  // Restored to the imported state: both are deleted, and a re-run is clean.
  await f.db.run("UPDATE agent_question_drafts SET state=$1 WHERE execution_id='e-draft2'", [JSON.stringify({ meta: {}, assets: [] })]);
  const report = await f.run();
  assert.equal(report.ok, true, JSON.stringify(report.discrepancies));
  const drafts = report.sources.find((s) => s.label === "learning")!.tables.find((table) => table.table === "agent_question_drafts")!;
  assert.equal(drafts.deleted, 2);
  assert.equal((await f.db.one<{ n: number }>("SELECT count(*)::int AS n FROM agent_question_drafts WHERE conversation_id=$1", [id]))!.n, 0);
  assert.equal((await f.run()).ok, true);
});

test("a blob reference in a source must point at an existing object", async (t) => {
  const f = await fixture(t);
  conversation(f.old, "00000000-0000-4000-8000-000000000031", [["user", "引用", `blob:image/png:${"0".repeat(64)}`]]);
  const report = await f.run();
  assert.deepEqual(report.discrepancies.map((d) => [d.kind, d.detail]), [["verification", "source blob reference without its object"]]);
});
