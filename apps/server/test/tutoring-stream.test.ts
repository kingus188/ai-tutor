import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { request as httpRequest } from "node:http";
import { test, type TestContext } from "node:test";
import { serve } from "@hono/node-server";
import { API_PREFIX } from "@ai-tutor/shared";
import type { TextStreamPart, ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Hono } from "hono";
import { createAuthenticatedApp as createApp, AUTH_HEADERS, testAuth } from "./authenticated-app";
import { handleError } from "../src/http/errors";
import { startPieceStream } from "../src/infra/llm/ai-sdk";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { tutoringRoutes } from "../src/modules/tutoring/tutoring.routes";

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
  const body = { messages: [{ role: "user", content: "开始" }], ...options };
  const post = (signal?: AbortSignal) => app.request(PATH, {
    method: "POST", headers: AUTH_HEADERS, body: JSON.stringify(body), signal,
  });
  const nextCall = () => {
    const gate = deferred<(typeof calls)[number]>();
    waiting.push(gate);
    return bounded(gate.promise);
  };
  return { app, model, body, post, nextCall, calls };
}

// A deliberately uncooperative iterator lets cancellation prove local read/return
// behavior even if the upstream provider ignores its abort signal.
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
const startTextStream = (iterator: AsyncIterable<TextStreamPart<ToolSet>>, signal?: AbortSignal) =>
  startPieceStream(iterator, signal, { reasoning: false });
const delta = (text: string): IteratorResult<TextStreamPart<ToolSet>> => ({ done: false, value: { type: "text-delta", id: "text", text } });

test("adapter settles a stalled first read and returns its source exactly once on abort", async () => {
  const upstream = source();
  const controller = new AbortController();
  const pending = startTextStream(upstream.iterator, controller.signal);
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  controller.abort();
  await assert.rejects(bounded(pending), { name: "AbortError" });
  await bounded(upstream.returned.promise);
  assert.equal(upstream.returns, 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  // A losing read rejection is observed, rather than becoming unhandled.
  upstream.reads[0].reject(new Error("late provider failure"));
});

test("adapter handles preaborted signals and cancellation during a later stalled read", async () => {
  const before = source();
  const preaborted = new AbortController();
  preaborted.abort();
  await assert.rejects(bounded(startTextStream(before.iterator, preaborted.signal)), { name: "AbortError" });
  assert.equal(before.reads.length, 0);
  assert.equal(before.returns, 1);
  assert.equal(getEventListeners(preaborted.signal, "abort").length, 0);

  const upstream = source();
  const controller = new AbortController();
  const pending = startTextStream(upstream.iterator, controller.signal);
  upstream.reads[0].resolve(delta("先看"));
  const chunks = await bounded(pending);
  assert.deepEqual(await chunks.next(), { done: false, value: { type: "text", text: "先看" } });
  const next = chunks.next();
  controller.abort();
  await assert.rejects(bounded(next), { name: "AbortError" });
  await bounded(chunks.return!());
  assert.equal(upstream.returns, 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("consumer return settles a pending local read even when upstream return stalls", async () => {
  const upstream = source();
  const controller = new AbortController();
  const pending = startTextStream(upstream.iterator, controller.signal);
  upstream.reads[0].resolve(delta("first"));
  const chunks = await pending;
  await chunks.next();
  const stalled = chunks.next();
  await bounded(chunks.return!());
  assert.deepEqual(await bounded(stalled), { done: true, value: undefined });
  assert.equal(upstream.returns, 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  upstream.reads[1].reject(new Error("late read failure"));
});

test("adapter releases the source on consumer return, errors, normal completion and empty EOF", async () => {
  for (const end of ["return-before-read", "break", "error-before", "error-after", "complete", "empty"] as const) {
    const upstream = source();
    const controller = new AbortController();
    const pending = startTextStream(upstream.iterator, controller.signal);
    if (end === "error-before") {
      upstream.reads[0].resolve({ done: false, value: { type: "error", error: new Error("upstream") } });
      await assert.rejects(pending, /upstream/);
    } else {
      upstream.reads[0].resolve(end === "empty" ? { done: true, value: undefined } : delta("hello"));
      const chunks = await pending;
      if (end === "return-before-read") await bounded(chunks.return!());
      else if (end === "break") { for await (const _ of chunks) break; }
      else if (end === "empty") assert.deepEqual(await chunks.next(), { done: true, value: undefined });
      else {
        assert.deepEqual((await chunks.next()).value, { type: "text", text: "hello" });
        const next = chunks.next();
        upstream.reads[1].resolve(end === "error-after"
          ? { done: false, value: { type: "error", error: new Error("upstream") } }
          : { done: true, value: undefined });
        if (end === "error-after") await assert.rejects(next, /upstream/);
        else assert.deepEqual(await next, { done: true, value: undefined });
      }
      await chunks.return!();
    }
    controller.abort();
    assert.equal(upstream.returns, 1, end);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0, end);
  }
});

test("abort racing with first text, completion or failure cleans up once", async () => {
  for (const event of [delta("hello"), { done: true, value: undefined }, { done: false, value: { type: "error", error: new Error("upstream") } }] as IteratorResult<TextStreamPart<ToolSet>>[]) {
    const upstream = source();
    const controller = new AbortController();
    const pending = startTextStream(upstream.iterator, controller.signal);
    upstream.reads[0].resolve(event);
    controller.abort();
    await assert.rejects(bounded(pending), { name: "AbortError" });
    assert.equal(upstream.returns, 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  }
});

test("chat preserves incremental UTF-8 output and releases normal provider resources", async () => {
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
    const req = httpRequest({ hostname: "127.0.0.1", port: address.port, path: PATH, method: "POST", headers: AUTH_HEADERS }, (res) => {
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
        const pending = startTextStream(upstream.iterator, signal);
        upstream.reads[0].resolve(end === "fail-before"
          ? { done: false, value: { type: "error", error: new Error("upstream") } }
          : delta("buffered"));
        const chunks = await pending;
        if (end === "cancel-handoff") controller.abort();
        return chunks;
      },
    }, { auth: testAuth, conversations: new ConversationRepository(testAuth.database) }));
    app.onError(handleError);
    const res = await bounded(app.request("/chat", { method: "POST", headers: AUTH_HEADERS, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }), signal: controller.signal }));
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

test("invalid history and unsupported system roles are rejected before the model", async () => {
  const s = setup();
  for (const body of [
    { messages: [] },
    { ...s.body, messages: [{ role: "system", content: "synthetic" }] },
  ]) {
    const res = await s.app.request(PATH, { method: "POST", headers: AUTH_HEADERS, body: JSON.stringify(body) });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, "INVALID_REQUEST");
  }
  assert.equal(s.model.doStreamCalls.length, 0);
});
