// Historical command name retained; this verifies the built private Agent API.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = process.cwd();
const directory = await mkdtemp(path.join(tmpdir(), "ai-tutor-agent-verify-"));
let child: ChildProcess | undefined;
let calls = 0;
let cancellations = 0;
let continueReply!: () => void;
const replyGate = new Promise<void>((resolve) => { continueReply = resolve; });
const dailyCallLimit = 7; // Two problem calls, four chat calls and one first-turn title.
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
  const database = path.join(directory, "agent.sqlite");
  const start = async (legacyPath = false) => {
    let diagnostics = "";
    child = spawn(process.execPath, [path.join(directory, "runtime/server/index.mjs")], {
      cwd: directory,
      env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), RUOYU_COMPAT_PORT: String(compatPort), RUOYU_COMPAT_HOST: "0.0.0.0", RUOYU_COMPAT_ALLOWED_IPS: "127.0.0.1", AGENT_DATABASE_PATH: legacyPath ? undefined : database, LEARNING_DATABASE_PATH: legacyPath ? database : undefined, LLM_API_KEY: "synthetic-key", LLM_MODEL: "synthetic", LLM_MODELS: "", LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`, LLM_DAILY_CALL_LIMIT: String(dailyCallLimit), LLM_REQUESTS_PER_MINUTE: "1000" },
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
    const saved = await post("tutoring/chat", { messages: [{ role: "user", content: "saved-question", image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==" }] }, compatBase, "saved-owner");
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
    assert.equal((await post("problems/recognize", { text: "quota" })).status, 429);
    assert.equal(calls, dailyCallLimit);
    await stop();
    await start(true);
    assert.equal((await post("problems/recognize", { text: "still-exhausted" })).status, 429);
    assert.equal(calls, dailyCallLimit);
    const restored = await (await fetch(`${compatBase}/api/v1/tutoring/conversations/${conversationId}`, { headers: { "X-Agent-Owner": "saved-owner" } })).json();
    assert.equal(restored.title, savedTitle);
    assert.equal(restored.messages.length, 4);
    assert.equal(restored.messages[0].image, "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==");
    const db = new DatabaseSync(database);
    try {
      const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name));
      assert.ok(names.every((name) => name.startsWith("llm_") || name.startsWith("agent_") || name.startsWith("sqlite_")));
      assert.equal(db.prepare("SELECT count(*) AS n FROM agent_conversations").get()!.n, 1);
    } finally { db.close(); }
    console.log("PASS: built Agent API, Ruoyu port, streaming, cancellation, persistent quotas, saved sessions/images after restart and owner isolation");
  } finally { await stop(); }
} finally {
  continueReply();
  upstream.closeAllConnections();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  await rm(directory, { recursive: true, force: true });
}
