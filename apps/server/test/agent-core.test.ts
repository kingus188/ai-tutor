import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { MIGRATIONS, migrate } from "../src/infra/db/migrations";
import { PGlite } from "@electric-sql/pglite";
import { pgliteDatabase } from "../src/infra/db/database";
import { testDatabase, TEST_DATABASE_URL, TEST_STORAGE_ENV } from "./support/database";
import { createCallLog } from "../src/infra/llm/call-log";
import { createModels } from "../src/infra/llm/models";

test("Agent startup needs model credentials and PostgreSQL only and rejects public binds", () => {
  const env = { LLM_API_KEY: "synthetic-key", ...TEST_STORAGE_ENV };
  const config = loadConfig(env);
  assert.equal(config.HOST, "127.0.0.1");
  assert.equal(config.PORT, 8787);
  assert.equal(config.RUOYU_COMPAT_PORT, 0);
  assert.equal(config.DATABASE_URL, TEST_DATABASE_URL);
  for (const host of ["0.0.0.0", "::", "192.0.2.1"])
    assert.throws(() => loadConfig({ ...env, HOST: host }), /HOST/);
  for (const port of ["-1", "65536", "1.5", "invalid", "8787"])
    assert.throws(() => loadConfig({ ...env, RUOYU_COMPAT_PORT: port }), /RUOYU_COMPAT_PORT/);
  assert.equal(loadConfig({ ...env, RUOYU_COMPAT_PORT: "8788", RUOYU_COMPAT_HOST: "127.0.0.1" }).RUOYU_COMPAT_PORT, 8788);
  // No SQLite fallback: a missing or non-Postgres URL refuses to start.
  assert.throws(() => loadConfig({ LLM_API_KEY: "k" }), /DATABASE_URL/);
  assert.throws(() => loadConfig({ ...env, DATABASE_URL: "data/learning.sqlite" }), /DATABASE_URL/);
  for (const legacy of ["AGENT_DATABASE_PATH", "LEARNING_DATABASE_PATH"])
  {
    assert.throws(() => loadConfig({ LLM_API_KEY: "k", [legacy]: "data/learning.sqlite" }), /不再使用 SQLite/);
    // Next to DATABASE_URL too: a forgotten SQLite setting must not start on an empty database.
    assert.throws(() => loadConfig({ ...env, [legacy]: "data/learning.sqlite" }), /删除这两项设置/);
  }
});

test("the schema holds only agent and model tables, no account or learning tables", async (t) => {
  const db = await testDatabase(t);
  const log = createCallLog({ db });
  await createModels({
    db, log, profiles: loadConfig({ LLM_API_KEY: "synthetic-key", ...TEST_STORAGE_ENV }).LLM_MODEL_PROFILES,
    maxOutputTokens: 100,
    provider: () => new MockLanguageModelV4(),
  });
  const names = (await db.query<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema='public'")).map((row) => row.name);
  assert.ok(names.includes("llm_model_settings"));
  assert.ok(names.includes("llm_calls"));
  assert.ok(names.every((name) => /^(llm_|agent_|schema_migrations$)/.test(name)), names.join(","));
});

test("upgrading v3 marks historical user photos without changing revisions or timestamps", async t => {
  const db = pgliteDatabase(await PGlite.create());
  t.after(() => db.close());
  await db.run("CREATE TABLE schema_migrations(version int4 PRIMARY KEY, applied_at int8 NOT NULL)");
  for (const migration of MIGRATIONS.filter(m => m.version <= 3)) {
    for (const sql of migration.statements) await db.run(sql);
    await db.run("INSERT INTO schema_migrations VALUES($1, 1)", [migration.version]);
  }
  const cases = [
    ["inline", "user", "data:image/png;base64,AA==", true],
    ["store", "user", "blob:image/png:hash", true],
    ["shared", "user", "original:reference", true],
    ["text", "user", null, false],
    ["assistant", "assistant", "data:image/png;base64,AA==", false],
  ] as const;
  for (const [id, role, image] of cases) {
    await db.run("INSERT INTO agent_conversations(id,owner_id,title,created_at,updated_at,revision) VALUES($1,'owner','t',1,2,3)", [id]);
    await db.run("INSERT INTO agent_messages(conversation_id,position,role,content,image) VALUES($1,0,$2,'q',$3)", [id, role, image]);
  }
  await migrate(db);
  assert.equal(await migrate(db), 0);
  for (const [id, , , attention] of cases)
    assert.deepEqual(await db.one("SELECT needs_attention,revision,updated_at FROM agent_conversations WHERE id=$1", [id]),
      { needs_attention: attention, revision: 3, updated_at: 2 });
});

test("re-running migrations preserves data and a newer schema refuses to start", async (t) => {
  const db = await testDatabase(t);
  await db.run("INSERT INTO llm_calls(at,operation,model_id,model,mode,status,error,attempt,duration_ms) VALUES(1,'chat','m','m','stream','ok','',1,17)");
  assert.equal(await migrate(db), 0);
  assert.equal((await db.one<{ duration_ms: number }>("SELECT duration_ms FROM llm_calls"))!.duration_ms, 17);
  await db.run("INSERT INTO schema_migrations VALUES($1, 0)", [MIGRATIONS.at(-1)!.version + 1]);
  await assert.rejects(migrate(db), /newer than this release/);
});

test("retired pages and account/learning endpoints are absent", async () => {
  const model = new MockLanguageModelV4();
  const app = createApp({ model });
  for (const path of ["/", "/account", "/admin", "/learning", "/api/v1/auth/me", "/api/v1/admin/users", "/api/v1/learning/students", "/api/v1/uploads", "/api/v1/mistakes", "/api/v1/homework", "/api/v1/vocabulary", "/api/v1/textbook-audio"])
    assert.equal((await app.request(path)).status, 404, path);
  assert.deepEqual(await (await app.request("/health")).json(), { ok: true });
  assert.equal(model.doGenerateCalls.length + model.doStreamCalls.length, 0);
});

test("all Agent endpoints reject browser-origin requests before model access", async () => {
  const model = new MockLanguageModelV4();
  const app = createApp({ model });
  const browserHeaders: Record<string, string>[] = [{ Origin: "null" }, { Origin: "https://example.test" }, { "Sec-Fetch-Site": "same-origin" }, { "Sec-Fetch-Site": "none" }];
  for (const headers of browserHeaders)
    for (const path of ["/health", "/api/v1/models", "/api/v1/tutoring/chat", "/api/v1/llm/models/settings"])
      assert.equal((await app.request(path, { headers })).status, 403);
  assert.equal(model.doGenerateCalls.length + model.doStreamCalls.length, 0);
});

test("stateless chat rejects saved conversation ids, invalid media and oversized bodies", async () => {
  const model = new MockLanguageModelV4();
  const app = createApp({ model });
  const body = { messages: [{ role: "user", content: "x" }] };
  for (const id of ["00000000-0000-4000-8000-000000000000", null, 1]) {
    const response = await app.request("/api/v1/tutoring/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, conversationId: id }) });
    assert.equal(response.status, 400);
  }
  assert.equal((await app.request("/api/v1/tutoring/chat", { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify(body) })).status, 415);
  assert.equal((await app.request("/api/v1/tutoring/chat", { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": String(128 * 1024 * 1024 + 1) }, body: JSON.stringify(body) })).status, 413);
  assert.equal(model.doGenerateCalls.length + model.doStreamCalls.length, 0);
});
test("worksheet and tutoring concurrency default to 4 and 10 and can be overridden independently", () => {
  const env = { LLM_API_KEY: "synthetic-key", ...TEST_STORAGE_ENV };
  const limits = (overrides: Record<string, string>) => {
    const config = loadConfig({ ...env, ...overrides });
    return [config.WORKSHEET_MAX_CONCURRENT, config.TUTORING_MAX_CONCURRENT];
  };
  assert.deepEqual(limits({}), [4, 10]);
  assert.deepEqual(limits({ WORKSHEET_MAX_CONCURRENT: "2" }), [2, 10]);
  assert.deepEqual(limits({ TUTORING_MAX_CONCURRENT: "12" }), [4, 12]);
  assert.deepEqual(limits({ WORKSHEET_MAX_CONCURRENT: "3", TUTORING_MAX_CONCURRENT: "8" }), [3, 8]);
});
