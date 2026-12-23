import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { request as httpRequest } from "node:http";
import { test, type TestContext } from "node:test";
import { serve } from "@hono/node-server";
import { API_PREFIX } from "@ai-tutor/shared";
import type { TextStreamPart, ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Hono } from "hono";
import { createApp, JSON_HEADERS } from "./test-app";
import { randomUUID } from "node:crypto";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { handleError } from "../src/http/errors";
import type { StreamPiece } from "../src/infra/llm/ai-sdk";
import { tutoringRoutes } from "../src/modules/tutoring/tutoring.routes";
import { testDatabase } from "./support/database";

const PATH = `${API_PREFIX}/tutoring/chat`;
const NOTICE = "\n\n（连接中断了，请再发一次）";
const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const FINISH = { type: "finish", finishReason: { unified: "stop", raw: undefined }, logprobs: undefined, usage: USAGE } as const;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function bounded<T>(promise: T | PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Lifecycle did not settle")), 3000); }),
    ]);
  } finally { clearTimeout(timer!); }
}

function silenceErrors(t: TestContext) {
  return t.mock.method(console, "error", () => {}).mock;
}

// Provider gates expose start/abort/resource release without timing assumptions.
function setup(options: { reasoning?: boolean } = {}) {
  const calls: Array<{
    signal: AbortSignal;
    aborted: ReturnType<typeof deferred<void>>;
    released: ReturnType<typeof deferred<void>>;
    text: (text: string) => void;
    finish: () => void;
    empty: () => void;
    fail: (error: Error) => void;
  }> = [];
  const waiting: Array<ReturnType<typeof deferred<(typeof calls)[number]>>> = [];
  const model = new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => {
      assert.ok(abortSignal);
      const signal = abortSignal;
      const aborted = deferred();
      const released = deferred();
      type Part = { type: "text-start" | "text-end"; id: string } | { type: "text-delta"; id: string; delta: string } | typeof FINISH;
      let controller!: ReadableStreamDefaultController<Part>;
      let ended = false;
      function release() {
        if (ended) return false;
        ended = true;
        signal.removeEventListener("abort", onAbort);
        released.resolve();
        return true;
      }
      function onAbort() {
        aborted.resolve();
        if (release()) controller.error(signal.reason);
      }
      const stream = new ReadableStream<Part>({
        start(c) { controller = c; },
        cancel() { release(); },
      });
      abortSignal.addEventListener("abort", onAbort, { once: true });
      controller.enqueue({ type: "text-start", id: "text" });
      const call = {
        signal: abortSignal,
        aborted,
        released,
        text(text: string) { controller.enqueue({ type: "text-delta", id: "text", delta: text }); },
        finish() {
          if (!release()) return;
          controller.enqueue({ type: "text-end", id: "text" });
          controller.enqueue(FINISH);
          controller.close();
        },
        empty() { if (release()) controller.close(); },
        fail(error: Error) { if (release()) controller.error(error); },
      };
      calls.push(call);
      waiting.shift()?.resolve(call);
      if (abortSignal.aborted) onAbort();
      return { stream };
    },
  });
  const app = createApp({ model });
  const body = { messages: [{ role: "user" as const, content: "开始" }], ...options };
  const post = (signal?: AbortSignal) => app.request(PATH, {
    method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body), signal,
  });
  const nextCall = () => {
    const gate = deferred<(typeof calls)[number]>();
    waiting.push(gate);
    return bounded(gate.promise);
  };
  return { app, model, body, post, nextCall, calls };
}

// A deliberately uncooperative iterator lets cancellation prove the route's own read/return
// behavior even if the model stream ignores its abort signal.
function source() {
  const reads: Array<ReturnType<typeof deferred<IteratorResult<TextStreamPart<ToolSet>>>>> = [];
  let returns = 0;
  const returned = deferred();
  const iterator = {
    [Symbol.asyncIterator]() { return this; },
    next() {
      const next = deferred<IteratorResult<TextStreamPart<ToolSet>>>();
      reads.push(next);
      return next.promise;
    },
    return() { returns++; returned.resolve(); return new Promise<IteratorResult<TextStreamPart<ToolSet>>>(() => {}); },
  };
  return { iterator, reads, returned, get returns() { return returns; } };
}
// The route relies on the model stream honoring its abort signal, so this stand-in does too:
// a stalled read ends on abort, error parts reject, and the source is released exactly once.
function textStream(upstream: ReturnType<typeof source>, signal: AbortSignal) {
  let released = false;
  let finishRead!: () => void;
  // Created up front so a read that is already stalled can still be ended by an abort.
  const stopped = new Promise<IteratorResult<StreamPiece>>((resolve) => {
    finishRead = () => resolve({ done: true, value: undefined });
  });
  const release = () => {
    if (released) return;
    released = true;
    signal.removeEventListener("abort", onAbort);
    void upstream.iterator.return();
  };
  const onAbort = () => {
    release();
    finishRead();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  const pull = async (): Promise<IteratorResult<StreamPiece>> => {
    // Promise.race keeps a late source rejection observed instead of unhandled.
    const next = await Promise.race([upstream.iterator.next(), stopped]);
    signal.throwIfAborted();
    if (next.done) { release(); return { done: true, value: undefined }; }
    const part = next.value;
    if (part.type === "error") { release(); throw part.error; }
    if (part.type !== "text-delta") throw new Error(`Unexpected model part ${part.type}.`);
    return { done: false, value: { type: "text", text: part.text } };
  };
  return {
    next: pull,
    return: () => { release(); return Promise.resolve<IteratorResult<StreamPiece>>({ done: true, value: undefined }); },
  };
}
// Hands the route a stream whose first piece is already in hand, like the real model stream.
function startingWith(first: IteratorResult<StreamPiece>, rest: ReturnType<typeof textStream>) {
  let buffered: IteratorResult<StreamPiece> | undefined = first;
  return {
    [Symbol.asyncIterator]() { return this; },
    async next(): Promise<IteratorResult<StreamPiece>> {
      const head = buffered;
      buffered = undefined;
      return head ?? rest.next();
    },
    return: () => rest.return(),
  };
}
const delta = (text: string): IteratorResult<TextStreamPart<ToolSet>> => ({ done: false, value: { type: "text-delta", id: "text", text } });

test("chat preserves incremental UTF-8 output and releases normal provider resources", async (t) => {
  const s = setup();
  const started = s.nextCall();
  const response = s.post();
  const call = await started;
  call.text("先看🙂");
  const res = await bounded(response);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "text/plain; charset=utf-8");
  const reader = res.body!.getReader();
  assert.equal(new TextDecoder().decode((await bounded(reader.read())).value), "先看🙂");
  call.text("下一步");
  call.finish();
  let rest = "";
  for (let next = await bounded(reader.read()); !next.done; next = await bounded(reader.read())) rest += new TextDecoder().decode(next.value);
  assert.equal(rest, "下一步");
  await bounded(call.released.promise);
  assert.equal(call.signal.aborted, false);
});

test("preaborted and waiting chat requests return REQUEST_CANCELLED without failure logs", async (t) => {
  const errors = silenceErrors(t);
  const s = setup();
  const before = new AbortController();
  before.abort();
  let res = await bounded(s.post(before.signal));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "REQUEST_CANCELLED");
  assert.equal(s.model.doStreamCalls.length, 0);

  const controller = new AbortController();
  const started = s.nextCall();
  const response = s.post(controller.signal);
  const call = await started;
  controller.abort();
  res = await bounded(response);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "REQUEST_CANCELLED");
  await bounded(call.aborted.promise);
  await bounded(call.released.promise);
  assert.equal(errors.calls.length, 0);
});

test("body reader cancellation and request abort during output stop generation quietly", async (t) => {
  const errors = silenceErrors(t);
  for (const cancelBody of [true, false]) {
    const s = setup();
    const controller = new AbortController();
    const started = s.nextCall();
    const response = s.post(controller.signal);
    const call = await started;
    call.text("first");
    const res = await bounded(response);
    const reader = res.body!.getReader();
    assert.equal(new TextDecoder().decode((await bounded(reader.read())).value), "first");
    if (cancelBody) await bounded(reader.cancel());
    else {
      const pending = reader.read();
      controller.abort();
      assert.deepEqual(await bounded(pending), { done: true, value: undefined });
    }
    await bounded(call.aborted.promise);
    await bounded(call.released.promise);
  }
  assert.equal(errors.calls.length, 0);
});

test("reasoning NDJSON cancellation stops generation while deltas are buffered", async (t) => {
  const errors = silenceErrors(t);
  for (const cancelBody of [true, false]) {
    const s = setup({ reasoning: true });
    const controller = new AbortController();
    const started = s.nextCall();
    const response = s.post(controller.signal);
    const call = await started;
    call.text("first");
    const res = await bounded(response);
    const reader = res.body!.getReader();
    assert.equal(new TextDecoder().decode((await bounded(reader.read())).value), '{"type":"text","text":"first"}\n');
    // The next delta sits in the coalescing buffer when the client goes away.
    call.text("buffered");
    if (cancelBody) await bounded(reader.cancel());
    else {
      const pending = reader.read();
      controller.abort();
      await bounded(pending);
    }
    await bounded(call.aborted.promise);
    await bounded(call.released.promise);
  }
  assert.equal(errors.calls.length, 0);
});

test("actual Node HTTP disconnect aborts the model before and during output", async (t) => {
  const errors = silenceErrors(t);
  for (const duringText of [false, true]) {
    const s = setup();
    const server = serve({ hostname: "127.0.0.1", port: 0, fetch: s.app.fetch });
    await bounded(new Promise<void>((resolve) => server.listening ? resolve() : server.once("listening", resolve)));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const firstData = deferred();
    const started = s.nextCall();
    const req = httpRequest({ hostname: "127.0.0.1", port: address.port, path: PATH, method: "POST", headers: JSON_HEADERS }, (res) => {
      res.on("data", () => firstData.resolve());
      res.on("error", () => {});
    });
    req.on("error", () => {});
    try {
      req.end(JSON.stringify(s.body));
      const call = await started;
      if (duringText) {
        call.text("first");
        await bounded(firstData.promise);
      }
      req.destroy();
      await bounded(call.aborted.promise);
      await bounded(call.released.promise);
      assert.equal(call.signal.aborted, true);
    } finally {
      req.destroy();
      if ("closeAllConnections" in server) server.closeAllConnections();
      await bounded(new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
    }
  }
  assert.equal(errors.calls.length, 0);
});

test("a disconnected owned HTTP turn completes once, or stops only on explicit replacement", { timeout: 15000 }, async t => {
  for (const phase of ["before headers", "during answer", "stop before headers", "stop offline", "fail offline", "finish races stop"] as const) {
    await t.test(phase, async t => {
      const db = await testDatabase(t);
      const repo = await new ConversationRepository(db).init();
      db.onClose(() => repo.executions.shutdown());
      const s = setup(), id = randomUUID(), owner = "student-a";
      const app = createApp({ model: s.model, conversations: repo, streamEventFlushMs: 0 });
      const detached = deferred();
      const server = serve({ hostname: "127.0.0.1", port: 0, fetch: (req, env) => {
        if (new URL(req.url).pathname === PATH) req.signal.addEventListener("abort", () => detached.resolve(), { once: true });
        return app.fetch(req, env);
      } });
      await bounded(new Promise<void>(resolve => server.listening ? resolve() : server.once("listening", resolve)));
      const address = server.address(); assert.ok(address && typeof address !== "string");
      const base = `http://127.0.0.1:${address.port}${PATH.slice(0, -5)}`;
      const get = (path: string, method = "GET", who = owner) => fetch(base + path, { method, headers: { ...JSON_HEADERS, "X-Agent-Owner": who } });
      const first = deferred();
      const started = s.nextCall();
      const req = httpRequest(base + "/chat", { method: "POST", headers: { ...JSON_HEADERS, "X-Agent-Owner": owner, "X-Client-Execution-Id": id } }, res => {
        res.on("data", () => first.resolve()); res.on("error", () => {});
      });
      req.on("error", () => {});
      t.after(async () => { req.destroy(); if ("closeAllConnections" in server) server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await db.close(); });
      req.end(JSON.stringify(s.body));
      const call = await started;
      const mid = phase !== "before headers" && phase !== "stop before headers";
      if (mid) { call.text("第一步"); await bounded(first.promise); }
      req.destroy(); await bounded(detached.promise);
      assert.equal(call.signal.aborted, false);
      const execution = `/executions/${id}`;
      const status = await get(execution); assert.equal(status.status, 200);
      const running = await status.json(); assert.equal(running.status, "running");
      assert.equal(running.answer, mid ? "第一步" : "");
      assert.equal((await get(execution + "/stop", "POST", "other")).status, 404);
      const duplicate = await fetch(base + "/chat", { method: "POST", headers: { ...JSON_HEADERS, "X-Agent-Owner": owner, "X-Client-Execution-Id": id }, body: JSON.stringify(s.body) });
      assert.equal(duplicate.status, 409); assert.equal((await duplicate.json()).error.code, "EXECUTION_ID_IN_USE");
      assert.equal((await get(execution + "/events", "GET", "other")).status, 404);
      const feed = phase === "during answer" ? await get(execution + "/events") : undefined;
      if (feed) assert.equal(feed.headers.get("Cache-Control"), "no-store, no-transform");
      const viewer = feed?.body?.getReader();
      if (viewer) assert.match(new TextDecoder().decode((await bounded(viewer.read())).value), /event: snapshot[\s\S]*第一步/);
      let expected = "completed";
      if (phase === "stop offline" || phase === "stop before headers") {
        expected = "cancelled";
        assert.equal((await (await get(execution + "/stop", "POST")).json()).status, "cancelled");
        await bounded(call.aborted.promise);
      } else if (phase === "fail offline") { expected = "failed"; call.fail(new Error("provider failure")); }
      else {
        const stop = phase === "finish races stop" ? get(execution + "/stop", "POST") : undefined;
        call.text("答案"); call.finish();
        if (stop) { expected = (await (await stop).json()).status; assert.ok(["completed", "cancelled"].includes(expected)); }
      }
      if (viewer) {
        let tail = "";
        while (true) {
          const part = await bounded(viewer.read());
          if (part.done) break;
          tail += new TextDecoder().decode(part.value);
        }
        assert.match(tail, /event: text[\s\S]*"text":"答案"/);
        assert.match(tail, /event: terminal[\s\S]*completed/);
        assert.doesNotMatch(tail, /第一步/);
      }
      await bounded(call.released.promise);
      await t.waitFor(async () => assert.equal((await (await get(execution)).json()).status, expected));
      const history = await (await get(`/conversations/${running.conversationId}?execution=true`)).json();
      if (expected === "completed") assert.deepEqual(history.messages.map((m: {content: string}) => m.content), ["开始", mid ? "第一步答案" : "答案"]);
      else {
        assert.deepEqual(history.messages, []);
        if (phase === "finish races stop") assert.ok(["第一步", "第一步答案"].includes(history.execution.answer));
        else assert.equal(history.execution.answer, mid ? "第一步" : "");
      }
      assert.equal((await (await get(execution + "/stop", "POST")).json()).status, expected);
      assert.equal(s.calls.length, 1);
    });
  }
});

test("a reloaded viewer receives the live summary once, then reasoning and answer deltas", async t => {
  const db = await testDatabase(t);
  const repo = await new ConversationRepository(db).init();
  db.onClose(() => repo.executions.shutdown());
  const disconnect = deferred(), buffered = deferred(), finish = deferred();
  let calls = 0;
  const app = new Hono().route("/", tutoringRoutes({
    async chat() {
      calls++;
      return (async function* (): AsyncGenerator<StreamPiece> {
        yield { type: "reasoning", text: "first " };
        await disconnect.promise;
        yield { type: "reasoning", text: "offline" };
        buffered.resolve();
        await finish.promise;
        yield { type: "reasoning", text: " last" };
        yield { type: "text", text: "answer" };
      })();
    },
  }, { conversations: repo, streamEventFlushMs: 0 }));
  app.onError(handleError);
  const headers = { ...JSON_HEADERS, Accept: "text/event-stream", "X-Agent-Owner": "student-a" };
  const controller = new AbortController();
  const original = await app.request("/chat", { method: "POST", headers, signal: controller.signal,
    body: JSON.stringify({ messages: [{ role: "user", content: "question" }], reasoning: true }) });
  const originalReader = original.body!.getReader();
  const decode = new TextDecoder();
  assert.match(decode.decode((await bounded(originalReader.read())).value), /first /);
  controller.abort();
  disconnect.resolve();
  await bounded(buffered.promise);
  const endpoint = "/executions/" + original.headers.get("X-Execution-Id") + "/events";
  assert.equal((await app.request(endpoint, { headers: { ...headers, "X-Agent-Owner": "other" } })).status, 404);
  const feed = await app.request(endpoint, { headers });
  const reader = feed.body!.getReader();
  assert.match(decode.decode((await bounded(reader.read())).value), /"text":"","reasoning":"first offline"/);
  finish.resolve();
  let tail = "";
  for (;;) {
    const part = await bounded(reader.read());
    if (part.done) break;
    tail += decode.decode(part.value);
  }
  assert.match(tail, /event: reasoning\ndata: {"text":" last"}/);
  assert.match(tail, /event: text\ndata: {"text":"answer"}/);
  assert.match(tail, /event: terminal/);
  assert.doesNotMatch(tail, /first|offline/);
  const completed = await (await app.request(endpoint, { headers })).text();
  assert.doesNotMatch(completed, /first|offline| last/);
  assert.equal(calls, 1);
});

test("an invalid client execution ID is rejected before a conversation or model call", async t => {
  const db = await testDatabase(t);  const repo = await new ConversationRepository(db).init(), s = setup();
  const app = createApp({ model: s.model, conversations: repo });
  const res = await app.request(PATH, { method: "POST", headers: { ...JSON_HEADERS, "X-Agent-Owner": "a", "X-Client-Execution-Id": "not-a-uuid" }, body: JSON.stringify(s.body) });
  assert.equal(res.status, 400); assert.equal(s.calls.length, 0);
  assert.equal((await db.one<any>("SELECT COUNT(*) AS n FROM agent_conversations"))!.n, 0);
});

test("shutdown interrupts detached work and waits for its final database writes", async t => {
  const db = await testDatabase(t);  const repo = await new ConversationRepository(db).init(), s = setup(), id = randomUUID();
  const app = createApp({ model: s.model, conversations: repo });
  const started = s.nextCall();
  const controller = new AbortController();
  const pending = app.request(PATH, { method: "POST", headers: { ...JSON_HEADERS, "X-Agent-Owner": "a", "X-Client-Execution-Id": id }, body: JSON.stringify(s.body), signal: controller.signal });
  const call = await started; controller.abort();
  await bounded(repo.executions.shutdown());
  assert.equal(call.signal.aborted, true);
  const saved = await repo.executions.detail("a", id);
  assert.equal(saved.status, "interrupted");
  (await repo.begin("a", { ...s.body, conversationId: saved.conversationId })).release();
  await pending;
});

test("an offline execution still times out before its first answer and releases the turn", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const db = await testDatabase(t);  const repo = await new ConversationRepository(db).init(), s = setup(), id = randomUUID();
  const app = createApp({ model: s.model, conversations: repo });
  const controller = new AbortController();
  const started = s.nextCall();
  const pending = app.request(PATH, { method: "POST", headers: { ...JSON_HEADERS, "X-Agent-Owner": "a", "X-Client-Execution-Id": id }, body: JSON.stringify(s.body), signal: controller.signal });
  const call = await started; controller.abort();
  t.mock.timers.tick(5 * 60_000);
  const res = await pending; assert.equal(res.status, 504);
  assert.equal(call.signal.aborted, true);
  const saved = await repo.executions.detail("a", id);
  assert.equal(saved.status, "failed"); assert.equal(saved.errorCode, "EXECUTION_TIMEOUT");
  assert.deepEqual((await repo.detail("a", saved.conversationId)).messages, []);
  (await repo.begin("a", { ...s.body, conversationId: saved.conversationId })).release();
});

test("genuine upstream errors retain JSON-before-text and notice-after-text behavior", async (t) => {
  const errors = silenceErrors(t);
  for (const afterText of [false, true]) {
    const s = setup();
    const started = s.nextCall();
    const response = s.post();
    const call = await started;
    if (afterText) call.text("partial");
    const res = afterText ? await bounded(response) : undefined;
    call.fail(new Error("synthetic upstream failure"));
    if (res) {
      assert.equal(res.status, 200);
      assert.equal(await bounded(res.text()), `partial${NOTICE}`);
    } else {
      const failure = await bounded(response);
      assert.equal(failure.status, 502);
      assert.equal((await failure.json()).error.code, "LLM_UNAVAILABLE");
    }
    await bounded(call.released.promise);
  }
  assert.equal(errors.calls.length, 2);
});

test("SDK no-output failures remain upstream errors rather than successful empty EOF", async (t) => {
  const errors = silenceErrors(t);
  const s = setup();
  const started = s.nextCall();
  const response = s.post();
  const call = await started;
  call.empty();
  const res = await bounded(response);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error.code, "LLM_UNAVAILABLE");
  assert.equal(errors.calls.length, 1);
});

test("cancelling one live request leaves a second request streaming normally", async (t) => {
  const errors = silenceErrors(t);
  const s = setup();
  const startedA = s.nextCall();
  const controller = new AbortController();
  const responseA = s.post(controller.signal);
  const a = await startedA;
  const startedB = s.nextCall();
  const responseB = s.post();
  const b = await startedB;
  b.text("independent");
  const resB = await bounded(responseB);
  controller.abort();
  assert.equal((await (await bounded(responseA)).json()).error.code, "REQUEST_CANCELLED");
  await bounded(a.aborted.promise);
  assert.equal(b.signal.aborted, false);
  b.text(" completion");
  b.finish();
  assert.equal(await bounded(resB.text()), "independent completion");
  assert.equal(errors.calls.length, 0);
});

test("route removes its listeners on completion, failure and cancellation", async (t) => {
  silenceErrors(t);
  for (const end of ["complete", "fail-before", "fail-after", "cancel-handoff", "cancel-body", "cancel-request"] as const) {
    const controller = new AbortController();
    let requestSignal!: AbortSignal;
    let operationSignal!: AbortSignal;
    const routeReturned = deferred();
    const upstream = source();
    const app = new Hono();
    app.use("*", async (c, next) => { requestSignal = c.req.raw.signal; await next(); routeReturned.resolve(); });
    app.route("/", tutoringRoutes({
      async chat(_, signal) {
        operationSignal = signal!;
        const stream = textStream(upstream, operationSignal);
        const pending = stream.next();
        upstream.reads[0].resolve(end === "fail-before"
          ? { done: false, value: { type: "error", error: new Error("upstream") } }
          : delta("buffered"));
        const first = await pending;
        if (end === "cancel-handoff") controller.abort();
        return startingWith(first, stream);
      },
    }));
    app.onError(handleError);
    const res = await bounded(app.request("/chat", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }), signal: controller.signal }));
    assert.equal(res.status, end === "cancel-handoff" ? 400 : end === "fail-before" ? 500 : 200);
    if (res.status === 200) {
      const reader = res.body!.getReader();
      assert.equal(new TextDecoder().decode((await bounded(reader.read())).value), "buffered");
      if (end === "cancel-body") await bounded(reader.cancel());
      else {
        const ending = reader.read();
        if (end === "cancel-request") controller.abort();
        else upstream.reads[1].resolve(end === "fail-after"
          ? { done: false, value: { type: "error", error: new Error("upstream") } }
          : { done: true, value: undefined });
        const next = await bounded(ending);
        if (end === "fail-after") {
          assert.equal(new TextDecoder().decode(next.value), NOTICE);
          assert.equal((await bounded(reader.read())).done, true);
        } else assert.equal(next.done, true);
      }
    }
    await bounded(routeReturned.promise);
    assert.equal(upstream.returns, 1, end);
    assert.equal(getEventListeners(requestSignal, "abort").length, 0, end);
    assert.equal(getEventListeners(operationSignal, "abort").length, 0, end);
  }
});

test("invalid history and unsupported system roles are rejected before the model", async (t) => {
  const s = setup();
  for (const body of [
    { messages: [] },
    { ...s.body, messages: [{ role: "system", content: "synthetic" }] },
  ]) {
    const res = await s.app.request(PATH, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, "INVALID_REQUEST");
  }
  assert.equal(s.model.doStreamCalls.length, 0);
});
