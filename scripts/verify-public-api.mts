// Run with npm run verify:public-api -- /absolute/log/directory in a disposable checkout.
// Rebuilds only this checkout's .next, uses mocked models and ephemeral loopback ports.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../apps/server/src/app";
// The consumer is deliberately plain JS and can also run without tsx.
import { createClient, createConversation, EXAMPLE_MESSAGES, runExample } from "../examples/tutoring-client.mjs";

const root = process.cwd();
const logs = process.argv[2] ? path.resolve(process.argv[2]) : await mkdtemp(path.join(tmpdir(), "ai-tutor-public-"));
await mkdir(logs, { recursive: true });
const IMAGE = "data:image/png;base64,iVBORw0KGgo=";
const SOLVED = "<subject>数学</subject><question>x + 1 = 3</question><answer>x=2</answer><steps>两边减1</steps><points>方程</points>";
const NOTICE = "\n\n（连接中断了，请再发一次）";
const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const FINISH = { type: "finish", finishReason: { unified: "stop", raw: undefined }, logprobs: undefined, usage: USAGE } as const;
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}
async function bounded<T>(promise: PromiseLike<T>, label: string, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);
    })]);
  } finally { clearTimeout(timer!); }
}
type Part = { type: "text-start" | "text-end"; id: string } | { type: "text-delta"; id: string; delta: string } | typeof FINISH;
function plan() {
  return {
    started: deferred(), aborted: deferred(), released: deferred(),
    signal: undefined as AbortSignal | undefined,
    text: (_text: string) => {}, finish: () => {}, fail: () => {},
    releaseCount: 0, ended: false,
  };
}
const plans = new Map<string, ReturnType<typeof plan>>();
const model = new MockLanguageModelV4({
  doGenerate: async ({ abortSignal }) => {
    abortSignal?.throwIfAborted();
    return { content: [{ type: "text", text: SOLVED }], finishReason: { unified: "stop", raw: undefined }, usage: USAGE, warnings: [] };
  },
  doStream: async ({ abortSignal, prompt }) => {
    assert.ok(abortSignal);
    const last = prompt.at(-1)!;
    const content = typeof last.content === "string" ? last.content : last.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
    const manual = plans.get(content);
    const p = manual ?? plan();
    p.signal = abortSignal;
    let controller!: ReadableStreamDefaultController<Part>;
    function release() {
      if (p.ended) return false;
      p.ended = true;
      p.releaseCount++;
      abortSignal!.removeEventListener("abort", onAbort);
      p.released.resolve();
      return true;
    }
    function onAbort() { p.aborted.resolve(); if (release()) controller.error(abortSignal!.reason); }
    const stream = new ReadableStream<Part>({ start(c) { controller = c; }, cancel() { release(); } });
    p.text = (text) => controller.enqueue({ type: "text-delta", id: "t", delta: text });
    p.finish = () => { if (release()) { controller.enqueue({ type: "text-end", id: "t" }); controller.enqueue(FINISH); controller.close(); } };
    p.fail = () => { if (release()) controller.error(new Error("synthetic upstream failure")); };
    abortSignal.addEventListener("abort", onAbort, { once: true });
    controller.enqueue({ type: "text-start", id: "t" });
    p.started.resolve();
    if (abortSignal.aborted) onAbort();
    else if (!manual) { p.text("答案：x=2。两边减1😀。"); p.finish(); }
    return { stream };
  },
});
// This synthetic contract run sends a whole suite from one loopback client.
const app = createApp({ model, rateLimit: { requestsPerMinute: 1000, trustProxy: false } });
const paths: string[] = [];
const backend = serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
  paths.push(new URL(request.url).pathname);
  return app.fetch(request);
} });
await once(backend, "listening");
const address = backend.address();
assert.ok(address && typeof address !== "string");
const origin = `http://127.0.0.1:${address.port}`;
const facts: Array<{ prefix: string; case: string }> = [];
let child: ChildProcess | undefined;
let building: ChildProcess | undefined;

async function stop(childProcess: ChildProcess | undefined) {
  if (!childProcess || childProcess.exitCode !== null || childProcess.signalCode !== null) return;
  const exited = once(childProcess, "exit");
  // Each build/server has its own process group, including npm's child process.
  const kill = (signal: NodeJS.Signals) => {
    if (process.platform !== "win32" && childProcess.pid) process.kill(-childProcess.pid, signal);
    else childProcess.kill(signal);
  };
  kill("SIGTERM");
  await bounded(exited, "child shutdown", 5000).catch(async () => {
    kill("SIGKILL");
    await bounded(exited, "forced child shutdown", 5000);
  });
}
async function reservePort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}
async function runCli(base: string, mode: "--text" | "--image", value: string, name: string) {
  const cli = spawn(process.execPath, ["examples/tutoring-client.mjs", base, mode, value], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
  });
  let transcript = "";
  cli.stdout.on("data", (piece) => { transcript += piece; });
  cli.stderr.on("data", (piece) => { transcript += piece; });
  try {
    const [code] = await bounded(once(cli, "exit"), "runnable Node CLI");
    assert.equal(code, 0, transcript);
    assert.equal(transcript.split("答案：x=2。两边减1😀。").length - 1, 4);
  } finally {
    await stop(cli);
    await writeFile(path.join(logs, name), transcript);
  }
}
async function builtWeb(prefix: string) {
  const name = prefix ? "prefix" : "root";
  building = spawn("npm", ["run", "build", "-w", "@ai-tutor/web"], {
    cwd: root, env: { ...process.env, API_ORIGIN: origin, NEXT_PUBLIC_BASE_PATH: prefix, NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
  });
  let buildLog = "";
  building.stdout!.on("data", (value) => { buildLog += value; });
  building.stderr!.on("data", (value) => { buildLog += value; });
  let code: number | null;
  try { [code] = await bounded(once(building, "exit"), "Next build", 120_000); }
  finally { await writeFile(path.join(logs, `${name}-build.log`), buildLog); }
  assert.equal(code, 0, `Next build failed; see ${logs}/${name}-build.log`);
  building = undefined;
  const next = path.join(root, "apps/web/.next");
  const standalone = path.join(next, "standalone/apps/web");
  await cp(path.join(next, "static"), path.join(standalone, ".next/static"), { recursive: true });
  await cp(path.join(root, "apps/web/public"), path.join(standalone, "public"), { recursive: true });
  const port = await reservePort();
  child = spawn(process.execPath, [path.join(standalone, "server.js")], {
    cwd: root, env: { ...process.env, HOSTNAME: "127.0.0.1", PORT: String(port), NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
  });
  let serverLog = "";
  const ready = deferred();
  child.stdout!.on("data", (value) => { serverLog += value; if (serverLog.includes("Ready in")) ready.resolve(); });
  child.stderr!.on("data", (value) => { serverLog += value; });
  child.once("exit", () => ready.resolve());
  await bounded(ready.promise, "Next readiness");
  assert.equal(child.exitCode, null, `Next stopped: ${serverLog}`);
  return { base: `http://127.0.0.1:${port}${prefix}`, save: () => writeFile(path.join(logs, `${name}-server.log`), serverLog) };
}
function prepare(name: string) { const p = plan(); plans.set(name, p); return p; }
function disconnected(base: string, name: string) {
  const first = deferred();
  let text = "";
  const request = httpRequest(`${base}/api/v1/tutoring/chat`, { method: "POST", headers: { "Content-Type": "application/json" } }, (response) => {
    response.setEncoding("utf8");
    response.on("data", (piece) => { text += piece; first.resolve(); });
    response.on("error", () => {});
  });
  request.on("error", () => {}); // Expected ECONNRESET when this caller disconnects.
  request.end(JSON.stringify({ messages: [{ role: "user", content: name }] }));
  return { request, first, get text() { return text; } };
}

try {
  for (const prefix of ["", "/tutor"]) {
    const web = await builtWeb(prefix);
    try {
      const page = await fetch(web.base, { signal: AbortSignal.timeout(10_000) });
      assert.equal(page.status, 200);
      const html = await page.text();
      const asset = html.match(/(?:src|href)="([^"]*\/_next\/static\/[^\"]+)"/);
      assert.ok(asset, "page has built browser assets");
      assert.equal((await fetch(new URL(asset[1].replaceAll("&amp;", "&"), web.base))).status, 200);
      facts.push({ prefix, case: "existing web page and static assets" });

      const generateStart = model.doGenerateCalls.length;
      for (const input of [{ text: "x + 1 = 3" }, { image: IMAGE }]) {
        const callStart = model.doStreamCalls.length;
        const history = await runExample({ baseUrl: web.base, input, signal: AbortSignal.timeout(10_000) });
        assert.equal(history.length, 8);
        for (let i = 0; i <= EXAMPLE_MESSAGES.length; i++) {
          const prompt = model.doStreamCalls[callStart + i].prompt;
          assert.equal(prompt.length, 2 + i * 2);
          const expected = i === 0 ? ("text" in input ? input.text : "请解答图片中的题目。") : EXAMPLE_MESSAGES[i - 1];
          const last = prompt.at(-1)!.content;
          assert.ok(Array.isArray(last));
          const lastPart = last.at(-1);
          assert.ok(lastPart?.type === "text");
          assert.equal(lastPart.text, expected);
          if ("image" in input) {
            const first = prompt[1].content;
            assert.ok(Array.isArray(first) && first[0].type === "file", "original image remains available for follow-up");
          }
        }
        assert.equal(model.doGenerateCalls.length, generateStart, "direct chat has no recognition/solve preflight");
        facts.push({ prefix, case: `direct ${"image" in input ? "image" : "text"} answer and complete follow-up history without credentials` });
      }
      const imageFile = path.join(logs, "synthetic-problem.png");
      await writeFile(imageFile, Buffer.from(IMAGE.split(",")[1], "base64"));
      await runCli(web.base, "--text", "x + 1 = 3", `${prefix ? "prefix" : "root"}-cli-text.log`);
      await runCli(web.base, "--image", imageFile, `${prefix ? "prefix" : "root"}-cli-image.log`);
      facts.push({ prefix, case: "plain Node CLI runs text and image workflows without runtime packages" });
      const client = createClient(web.base, { fetchImpl: async (input, options = {}) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        const headers = new Headers(options.headers);
        headers.set("Accept-Encoding", "gzip");
        const response = await fetch(url, { ...options,
          headers,
          signal: options.signal ?? AbortSignal.timeout(10_000),
        });
        if (response.ok && url.pathname.endsWith("/tutoring/chat")) {
          assert.equal(response.headers.get("cache-control"), "no-store, no-transform");
          assert.equal(response.headers.get("content-encoding"), null, "gzip negotiation must not buffer chat");
        }
        return response;
      } });
      const problem = await client.recognize({ text: "x + 1 = 3" });
      const solution = await client.solve(problem);
      assert.deepEqual(solution, { answer: "x=2", steps: "两边减1", points: "方程" });
      // Same initial request and history shapes used by the existing browser consumer.
      assert.equal(await client.chat({ messages: [{ role: "user", content: "x + 1 = 3" }] }), "答案：x=2。两边减1😀。");
      facts.push({ prefix, case: "plaintext JSON solve and direct browser opening request" });

      const gated = prepare("gated");
      const first = deferred();
      let visible = "";
      const incremental = client.chat({ messages: [{ role: "user", content: "gated" }] }, { onText: (piece: string) => { visible += piece; first.resolve(); } })
        .then((text: string) => ({ text }), (error: unknown) => ({ error }));
      await bounded(gated.started.promise, "gated model start");
      gated.text("你😀");
      await bounded(first.promise, "first public text");
      console.log(`First gated text at ${prefix || "/"}: ${JSON.stringify(visible)}`);
      assert.equal(visible, "你😀");
      assert.equal(gated.ended, false, "continuation has not been released");
      gated.text("好"); gated.finish();
      assert.deepEqual(await bounded(incremental, "incremental completion"), { text: "你😀好" });
      assert.equal(gated.releaseCount, 1);
      facts.push({ prefix, case: "first UTF-8 text readable before gated continuation" });

      const callsBefore = model.doStreamCalls.length;
      await assert.rejects(client.chat({ messages: [] }),
        (error: any) => error.status === 400 && error.code === "INVALID_REQUEST");
      await assert.rejects(client.chat({ messages: [{ role: "system", content: "forged" }] }),
        (error: any) => error.status === 400 && error.code === "INVALID_REQUEST");
      assert.equal(model.doStreamCalls.length, callsBefore);
      facts.push({ prefix, case: "invalid history/role rejected as JSON before model/stream" });

      for (const afterText of [false, true]) {
        const name = afterText ? "failure-after" : "failure-before";
        const p = prepare(name);
        const first = deferred();
        const failed = client.chat({ messages: [{ role: "user", content: name }] }, { onText: () => { first.resolve(); } });
        // Observe the rejection immediately, before opening the failure gate.
        const outcome = failed.then((text: string) => ({ text }), (error: any) => ({ error }));
        await bounded(p.started.promise, "failure model start");
        if (afterText) { p.text("partial"); await bounded(first.promise, "partial text"); }
        p.fail();
        const result = await bounded(outcome, "upstream failure");
        if (afterText) assert.deepEqual(result, { text: "partial" + NOTICE });
        else { assert.ok("error" in result); assert.equal(result.error.status, 502); assert.equal(result.error.code, "LLM_UNAVAILABLE"); }
        assert.equal(p.releaseCount, 1);
        facts.push({ prefix, case: afterText ? "genuine failure appends interrupted plain text" : "genuine pre-text failure returns JSON 502" });
      }

      for (const transport of ["abort", "disconnect"]) for (const afterText of [false, true]) {
        const name = `${transport}-${afterText}`;
        const p = prepare(name);
        const first = deferred();
        const abort = new AbortController();
        const raw = transport === "disconnect" ? disconnected(web.base, name) : undefined;
        const conversation = createConversation(client);
        let visible = "";
        const outcome = raw ? undefined : conversation.send(name, { signal: abort.signal, onText: (piece: string) => { visible += piece; first.resolve(); } })
          .then(() => "unexpected success", () => "cancelled");
        await bounded(p.started.promise, "cancel model start");
        if (afterText) { p.text("partial"); await bounded(raw ? raw.first.promise : first.promise, "cancel first text"); }
        if (raw) raw.request.destroy(); else abort.abort();
        await bounded(p.aborted.promise, "public cancellation reaches model");
        await bounded(p.released.promise, "cancel resources released");
        assert.equal(p.signal!.aborted, true);
        assert.equal(p.releaseCount, 1);
        if (outcome) { assert.equal(await bounded(outcome, "client cancellation"), "cancelled"); assert.deepEqual(conversation.messages, []); }
        assert.equal(raw ? raw.text : visible, afterText ? "partial" : "");
        facts.push({ prefix, case: `${transport} ${afterText ? "during" : "before"} text reaches model with no notice` });
      }

      const a = prepare("concurrent-a"), b = prepare("concurrent-b");
      const abort = new AbortController();
      const firstB = deferred();
      const cancelled = client.chat({ messages: [{ role: "user", content: "concurrent-a" }] }, { signal: abort.signal }).catch(() => "cancelled");
      const survivor = client.chat({ messages: [{ role: "user", content: "concurrent-b" }] }, { onText: () => { firstB.resolve(); } });
      await bounded(Promise.all([a.started.promise, b.started.promise]), "concurrent starts");
      b.text("still"); await bounded(firstB.promise, "survivor first text");
      abort.abort(); await bounded(a.aborted.promise, "concurrent abort");
      assert.notEqual(a.signal, b.signal); assert.equal(b.signal!.aborted, false);
      b.text(" alive"); b.finish();
      assert.equal(await bounded(survivor, "survivor completion"), "still alive");
      assert.equal(await bounded(cancelled, "cancelled completion"), "cancelled");
      assert.equal(a.releaseCount, 1); assert.equal(b.releaseCount, 1);
      facts.push({ prefix, case: "concurrent cancellation leaves survivor streaming" });
      assert.ok(paths.every((url) => url.startsWith("/api/v1/")), "prefix is removed by rewrite before backend");
      console.log(`PASS ${prefix || "/"}: ${facts.filter((fact) => fact.prefix === prefix).length} public-path scenarios`);
    } finally {
      for (const p of plans.values()) if (!p.ended) p.finish();
      await stop(child); await web.save(); child = undefined; plans.clear();
    }
  }
  await writeFile(path.join(logs, "public-api-results.json"), JSON.stringify({ facts, forwardedPaths: [...new Set(paths)] }, null, 2));
  console.log(`Evidence: ${logs}`);
} catch (error) {
  await writeFile(path.join(logs, "public-api-failure.json"), JSON.stringify({ facts, error: String(error) }, null, 2));
  throw error;
} finally {
  for (const p of plans.values()) if (!p.ended) p.finish();
  await stop(building);
  await stop(child);
  if ("closeAllConnections" in backend) backend.closeAllConnections();
  await new Promise<void>((resolve) => backend.close(() => resolve()));
}
