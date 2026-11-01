import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { openAgentDatabase } from "../src/infra/db/agent.database";
import { createCallLog } from "../src/infra/llm/call-log";
import { createModels } from "../src/infra/llm/models";

test("Agent startup needs model credentials only and rejects public binds", () => {
  const env = { LLM_API_KEY: "synthetic-key" };
  const config = loadConfig(env);
  assert.equal(config.HOST, "127.0.0.1");
  assert.equal(config.PORT, 8787);
  assert.equal(config.RUOYU_COMPAT_PORT, 0);
  for (const host of ["0.0.0.0", "::", "192.0.2.1"])
    assert.throws(() => loadConfig({ ...env, HOST: host }), /HOST/);
  for (const port of ["-1", "65536", "1.5", "invalid", "8787"])
    assert.throws(() => loadConfig({ ...env, RUOYU_COMPAT_PORT: port }), /RUOYU_COMPAT_PORT/);
  assert.equal(loadConfig({ ...env, RUOYU_COMPAT_PORT: "8788", RUOYU_COMPAT_HOST: "127.0.0.1" }).RUOYU_COMPAT_PORT, 8788);
  assert.equal(loadConfig({ ...env, LEARNING_DATABASE_PATH: "previous.sqlite" }).AGENT_DATABASE_PATH, "previous.sqlite");
  assert.equal(loadConfig({ ...env, LEARNING_DATABASE_PATH: "previous.sqlite", AGENT_DATABASE_PATH: "agent.sqlite" }).AGENT_DATABASE_PATH, "agent.sqlite");
});

test("fresh Agent storage initializes no account, learning or conversation tables", () => {
  const db = openAgentDatabase(":memory:");
  try {
    const log = createCallLog({ db });
    createModels({
      db, log, profiles: loadConfig({ LLM_API_KEY: "synthetic-key" }).LLM_MODEL_PROFILES,
      dailyCalls: 10, maxOutputTokens: 100,
      provider: () => new MockLanguageModelV4(),
    });
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
    assert.ok(names.includes("llm_daily_usage"));
    assert.ok(names.includes("llm_calls"));
    assert.ok(names.every((name) => String(name).startsWith("llm_") || String(name).startsWith("sqlite_")));
  } finally { db.close(); }
});

test("opening an existing database preserves retired data and model usage", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-tutor-agent-db-"));
  const path = join(dir, "learning.sqlite");
  let db = openAgentDatabase(path);
  try {
    db.exec("CREATE TABLE learning_students(id TEXT); INSERT INTO learning_students VALUES ('retained'); CREATE TABLE llm_daily_usage(id INTEGER PRIMARY KEY, day TEXT NOT NULL, calls INTEGER NOT NULL); INSERT INTO llm_daily_usage VALUES(1, '2026-11-01', 17)");
    db.close();
    db = openAgentDatabase(path);
    createCallLog({ db });
    assert.equal(db.prepare("SELECT id FROM learning_students").get()!.id, "retained");
    assert.equal(db.prepare("SELECT calls FROM llm_daily_usage").get()!.calls, 17);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("retired pages and account/learning/history endpoints are absent", async () => {
  const model = new MockLanguageModelV4();
  const app = createApp({ model });
  for (const path of ["/", "/account", "/admin", "/learning", "/api/v1/auth/me", "/api/v1/admin/users", "/api/v1/learning/students", "/api/v1/uploads", "/api/v1/mistakes", "/api/v1/homework", "/api/v1/vocabulary", "/api/v1/textbook-audio", "/api/v1/tutoring/conversations"])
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
  assert.equal((await app.request("/api/v1/tutoring/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, ignored: "x".repeat(8 * 1024 * 1024) }) })).status, 413);
  assert.equal(model.doGenerateCalls.length + model.doStreamCalls.length, 0);
});
