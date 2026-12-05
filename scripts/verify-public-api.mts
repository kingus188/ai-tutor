// Historical command name retained; this verifies the built private Agent API.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { AwsClient } from "aws4fetch";
import pg from "pg";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = process.cwd();
// An administrative connection to a disposable PostgreSQL; the check creates and drops
// its own database there. Local example: docker run --rm -e POSTGRES_PASSWORD=postgres
// -p 5432:5432 postgres:18-alpine, then VERIFY_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
const adminUrl = process.env.VERIFY_DATABASE_URL;
if (!adminUrl) {
  console.error("verify:public-api needs VERIFY_DATABASE_URL: an admin postgres:// URL of a disposable server");
  process.exit(1);
}
// A disposable S3-compatible store (CI starts MinIO); the check creates and removes its
// own bucket there. Local example: docker run --rm -p 9000:9000 pgsty/minio server /data,
// then VERIFY_S3_ENDPOINT=http://127.0.0.1:9000 (minioadmin/minioadmin by default).
const s3Endpoint = process.env.VERIFY_S3_ENDPOINT;
if (!s3Endpoint) {
  console.error("verify:public-api needs VERIFY_S3_ENDPOINT: an S3-compatible endpoint whose credentials may create buckets");
  process.exit(1);
}
const s3 = {
  S3_ENDPOINT: s3Endpoint,
  S3_REGION: "us-east-1",
  S3_BUCKET: `ai-tutor-verify-${randomBytes(6).toString("hex")}`,
  S3_ACCESS_KEY_ID: process.env.VERIFY_S3_ACCESS_KEY_ID ?? "minioadmin",
  S3_SECRET_ACCESS_KEY: process.env.VERIFY_S3_SECRET_ACCESS_KEY ?? "minioadmin",
  S3_PREFIX: "verify/",
};
const s3Admin = new AwsClient({ accessKeyId: s3.S3_ACCESS_KEY_ID, secretAccessKey: s3.S3_SECRET_ACCESS_KEY, region: s3.S3_REGION, service: "s3" });
const bucketUrl = `${s3Endpoint.replace(/\/+$/, "")}/${s3.S3_BUCKET}`;
const bucketKeys = async () => [...(await (await s3Admin.fetch(`${bucketUrl}?list-type=2`)).text()).matchAll(/<Key>([^<]+)<\/Key>/g)].map((match) => match[1]);
const IMAGE_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==";
const IMAGE = `data:image/png;base64,${IMAGE_DATA}`;
const databaseName = `ai_tutor_verify_${randomBytes(6).toString("hex")}`;
const admin = new pg.Client({ connectionString: adminUrl });
await admin.connect();
const databaseUrl = new URL(adminUrl);
databaseUrl.pathname = `/${databaseName}`;
let directory = "";
let child: ChildProcess | undefined;
let calls = 0;
let cancellations = 0;
let continueReply!: () => void;
const replyGate = new Promise<void>((resolve) => { continueReply = resolve; });
const callsBeforeRestart = 8; // Three problem calls, four chat calls and one first-turn title.
const savedTitle = "Saved equation";
const solved = "<subject>数学</subject><question>x+1=3</question><answer>x=2</answer><steps>两边减1</steps><points>方程</points>";
const upstream = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  calls++;
  if (!body.stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    const content = JSON.stringify(body.messages).includes("saved-question") ? JSON.stringify({ title: savedTitle }) : solved;
    res.end(JSON.stringify({ id: "synthetic", object: "chat.completion", created: 0, model: "synthetic", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    return;
  }
  const cancelled = JSON.stringify(body.messages).includes("cancel-this-request");
  res.on("close", () => { if (!res.writableEnded) cancellations++; });
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const event = (delta: object, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ id: "synthetic", object: "chat.completion.chunk", created: 0, model: "synthetic", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  res.write(event({ role: "assistant", content: "答案：x=2😀" }));
  if (cancelled) return;
  await replyGate;
  if (!res.destroyed) res.end(event({ content: "，两边减1。" }) + event({}, "stop") + "data: [DONE]\n\n");
});

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

try {
  // Inside the try, so the finally drops the database whatever fails later.
  await admin.query(`CREATE DATABASE ${databaseName}`);
  assert.equal((await s3Admin.fetch(bucketUrl, { method: "PUT" })).status, 200);
  directory = await mkdtemp(path.join(tmpdir(), "ai-tutor-agent-verify-"));
  await mkdir(path.join(directory, "runtime/server"), { recursive: true });
  await copyFile(path.join(root, "apps/server/dist/index.js"), path.join(directory, "runtime/server/index.mjs"));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const port = await freePort();
  const compatPort = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const compatBase = `http://127.0.0.1:${compatPort}`;
  const start = async (env: Record<string, string | undefined> = { DATABASE_URL: databaseUrl.href, ...s3 }) => {
    let diagnostics = "";
    child = spawn(process.execPath, [path.join(directory, "runtime/server/index.mjs")], {
      cwd: directory,
      env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), RUOYU_COMPAT_PORT: String(compatPort), RUOYU_COMPAT_HOST: "0.0.0.0", RUOYU_COMPAT_ALLOWED_IPS: "127.0.0.1", DATABASE_URL: undefined, AGENT_DATABASE_PATH: undefined, LEARNING_DATABASE_PATH: undefined, ...env, LLM_API_KEY: "synthetic-key", LLM_MODEL: "synthetic", LLM_MODELS: "", LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`, LLM_DAILY_CALL_LIMIT: undefined, LLM_REQUESTS_PER_MINUTE: "1000", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.on("error", (error) => { diagnostics = error.message; });
    child.stdout?.on("data", (data) => { diagnostics = (diagnostics + data).slice(-4096); });
    child.stderr?.on("data", (data) => { diagnostics = (diagnostics + data).slice(-4096); });
    for (let attempt = 0; attempt < 150; attempt++) {
      if (child.exitCode !== null) throw new Error(`Agent exited: ${diagnostics}`);
      try {
        if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(500) })).ok) return;
      } catch { /* The process has not started listening yet. */ }
      await delay(30);
    }
    throw new Error(`Agent did not start: ${diagnostics}`);
  };
  const stop = async () => {
    if (!child || child.exitCode !== null) return;
    const exited = once(child, "exit");
    const timer = setTimeout(() => child?.kill("SIGKILL"), 5000);
    child.kill("SIGTERM");
    try { await exited; } finally { clearTimeout(timer); }
  };
  const post = (route: string, body: unknown, endpoint = base, owner?: string) => fetch(`${endpoint}/api/v1/${route}`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(owner ? { "X-Agent-Owner": owner } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
  try {
    await start();
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${compatPort}/health`)).json(), { ok: true });
    assert.equal((await fetch(`http://127.0.0.1:${compatPort}/api/v1/llm/usage`)).status, 404);
    assert.equal((await fetch(`${base}/api/v1/models`, { headers: { Origin: "https://example.test" } })).status, 403);
    assert.equal((await fetch(`${base}/api/v1/auth/me`)).status, 404);
    assert.deepEqual(await (await post("problems/recognize", { text: "x+1=3" })).json(), { subject: "数学", question: "x+1=3" });
    assert.deepEqual(await (await post("problems/solve", { subject: "数学", question: "x+1=3" })).json(), { answer: "x=2", steps: "两边减1", points: "方程" });
    const response = await post("tutoring/chat", { messages: [{ role: "user", content: "x+1=3" }], reasoning: true }, compatBase);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type")!, /application\/x-ndjson/);
    assert.equal(response.headers.get("x-conversation-id"), null);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = decoder.decode((await reader.read()).value, { stream: true });
    assert.match(text, /x=2😀/);
    continueReply();
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      text += decoder.decode(next.value, { stream: true });
    }
    text += decoder.decode();
    assert.equal(text.trim().split("\n").map((line) => JSON.parse(line).text).join(""), "答案：x=2😀，两边减1。");
    const saved = await post("tutoring/chat", { messages: [{ role: "user", content: "saved-question", image: IMAGE }] }, compatBase, "saved-owner");
    assert.equal(saved.status, 200);
    const conversationId = saved.headers.get("X-Conversation-Id");
    assert.ok(conversationId);
    await saved.text();
    const followed = await post("tutoring/chat", { conversationId, messages: [{ role: "user", content: "saved-followup" }] }, compatBase, "saved-owner");
    assert.equal(followed.status, 200);
    await followed.text();
    assert.equal((await fetch(`${compatBase}/api/v1/tutoring/conversations/${conversationId}`, { headers: { "X-Agent-Owner": "other-owner" } })).status, 404);
    const cancelled = await post("tutoring/chat", { messages: [{ role: "user", content: "cancel-this-request" }] }, compatBase);
    assert.equal(cancelled.status, 200);
    const cancelledReader = cancelled.body!.getReader();
    await cancelledReader.read();
    await cancelledReader.cancel();
    for (let attempt = 0; attempt < 100 && !cancellations; attempt++) await delay(20);
    assert.equal(cancellations, 1);
    // No daily quota: calls keep reaching the model.
    assert.equal((await post("problems/recognize", { text: "x+1=3" })).status, 200);
    assert.equal(calls, callsBeforeRestart);
    await stop();
    // A deployment still configured for SQLite refuses to start instead of losing data.
    await assert.rejects(start({ AGENT_DATABASE_PATH: path.join(directory, "learning.sqlite") }), /不再使用 SQLite/);
    // Without a reachable bucket the service refuses to start rather than lose images.
    await assert.rejects(start({ DATABASE_URL: databaseUrl.href, ...s3, S3_BUCKET: `${s3.S3_BUCKET}-missing` }), /对象存储不可用/);
    // A deployment still setting the removed daily quota is told so instead of running uncapped unawares.
    await assert.rejects(start({ DATABASE_URL: databaseUrl.href, ...s3, LLM_DAILY_CALL_LIMIT: "1000" }), /LLM_DAILY_CALL_LIMIT: 已移除/);
    await start();
    assert.equal((await post("problems/recognize", { text: "x+1=3" })).status, 200);
    assert.equal(calls, callsBeforeRestart + 1);
    const restored = await (await fetch(`${compatBase}/api/v1/tutoring/conversations/${conversationId}`, { headers: { "X-Agent-Owner": "saved-owner" } })).json();
    assert.equal(restored.title, savedTitle);
    assert.equal(restored.messages.length, 4);
    assert.equal(restored.messages[0].image, IMAGE);
    const savedUrl = `${compatBase}/api/v1/tutoring/conversations/${conversationId}`;
    const savedOwner = { "X-Agent-Owner": "saved-owner" };
    const removed = await fetch(savedUrl, { method: "DELETE", headers: savedOwner });
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { id: conversationId });
    assert.equal((await fetch(savedUrl, { headers: savedOwner })).status, 404);
    // The database and object-store checks below must still find the retained photo.
    const db = new pg.Client({ connectionString: databaseUrl.href });
    await db.connect();
    try {
      const names = (await db.query("SELECT table_name AS name FROM information_schema.tables WHERE table_schema='public'")).rows.map((row) => String(row.name));
      assert.ok(names.every((name) => /^(llm_|agent_|schema_migrations$)/.test(name)), names.join(","));
      assert.equal((await db.query("SELECT count(*)::int AS n FROM agent_conversations")).rows[0].n, 1);
      // Image bytes are in the object store only: no inline copy in any persisted field.
      const columns = (await db.query("SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public' AND data_type IN ('text','jsonb','character varying')")).rows;
      for (const { table_name, column_name } of columns) {
        const inline = await db.query(`SELECT 1 FROM "${table_name}" WHERE "${column_name}"::text LIKE '%base64,%' OR "${column_name}"::text LIKE '%iVBORw0KGgo%' LIMIT 1`);
        assert.equal(inline.rowCount, 0, `${table_name}.${column_name} holds image bytes`);
      }
      const bytes = Buffer.from(IMAGE_DATA, "base64");
      const sha = createHash("sha256").update(bytes).digest("hex");
      assert.equal((await db.query("SELECT image FROM agent_messages WHERE position=0")).rows[0].image, `blob:image/png:${sha}`);
      // Besides the startup probe object, exactly one image object.
      const keys = (await bucketKeys()).filter((key) => key !== "verify/health-check");
      assert.equal(keys.length, 1);
      assert.ok(keys[0].startsWith("verify/images/") && keys[0].endsWith(`/${sha}`), keys[0]);
      assert.deepEqual(Buffer.from(await (await s3Admin.fetch(`${bucketUrl}/${keys[0]}`)).arrayBuffer()), bytes);
    } finally { await db.end(); }
    console.log("PASS: built Agent API, Ruoyu port, streaming, cancellation, no daily quota, saved sessions/images (S3 by reference) after restart and owner isolation");
  } finally { await stop(); }
} finally {
  continueReply();
  upstream.closeAllConnections();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  if (directory) await rm(directory, { recursive: true, force: true });
  await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`).catch(() => {});
  try {
    for (const key of await bucketKeys()) await s3Admin.fetch(`${bucketUrl}/${key}`, { method: "DELETE" });
    await s3Admin.fetch(bucketUrl, { method: "DELETE" });
  } catch { /* The bucket was never created. */ }
  await admin.end();
}
