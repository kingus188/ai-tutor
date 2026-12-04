import assert from "node:assert/strict";
import { test } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createApp, JSON_HEADERS } from "./test-app";
import { loadConfig } from "../src/config";
import { coalescePieces, type StreamPiece } from "../src/infra/llm/ai-sdk";
import { TEST_DATABASE_URL } from "./support/database";

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("did not settle")), 3000); }),
    ]);
  } finally { clearTimeout(timer!); }
}

async function collect(pieces: AsyncIterable<StreamPiece>) {
  const out: StreamPiece[] = [];
  for await (const piece of pieces) out.push(piece);
  return out;
}

async function* from(pieces: StreamPiece[]) {
  for (const piece of pieces) yield piece;
}

const r = (text: string): StreamPiece => ({ type: "reasoning", text });
const t = (text: string): StreamPiece => ({ type: "text", text });

test("passes the first piece through, then coalesces and flushes on type switch and end", async () => {
  const source = [r("想"), r("先"), r("移"), r("项"), t("x"), t(" = "), t("2"), r("再检查")];
  assert.deepEqual(await collect(coalescePieces(from(source), { flushMs: 1000 })), [
    r("想"), r("先移项"), t("x = 2"), r("再检查"),
  ]);
});

test("flushMs 0 keeps per-delta events", async () => {
  const source = [r("先"), r("移"), t("x")];
  assert.deepEqual(await collect(coalescePieces(from(source), { flushMs: 0 })), source);
});

test("flushes once maxBytes of UTF-8 text accumulate", async () => {
  // Each 题 is 3 UTF-8 bytes: 4 deltas reach the 12-byte cap.
  const source = Array.from({ length: 7 }, () => t("题"));
  assert.deepEqual(await collect(coalescePieces(from(source), { flushMs: 1000, maxBytes: 12 })), [
    t("题"), t("题题题题"), t("题题"),
  ]);
});

test("flushes buffered text after the window while the source stalls", async () => {
  const stall = deferred();
  let returned = 0;
  const source: AsyncIterable<StreamPiece> = {
    [Symbol.asyncIterator]() {
      let step = 0;
      return {
        async next() {
          step += 1;
          if (step <= 3) return { done: false, value: r(String(step)) };
          await stall.promise;
          return { done: true, value: undefined };
        },
        async return() { returned += 1; return { done: true, value: undefined }; },
      };
    },
  };
  const iterator = coalescePieces(source, { flushMs: 10 })[Symbol.asyncIterator]();
  assert.deepEqual(await iterator.next(), { done: false, value: r("1") });
  assert.deepEqual(await iterator.next(), { done: false, value: r("23") });
  stall.resolve();
  assert.deepEqual(await iterator.next(), { done: true, value: undefined });
  assert.equal(returned, 1);
});

test("buffered text is delivered before a source error", async () => {
  async function* failing() {
    yield t("先");
    yield t("已经");
    yield t("输出");
    throw new Error("upstream");
  }
  const seen: StreamPiece[] = [];
  await assert.rejects(async () => {
    for await (const piece of coalescePieces(failing(), { flushMs: 1000 })) seen.push(piece);
  }, /upstream/);
  assert.deepEqual(seen, [t("先"), t("已经输出")]);
});

test("a consumer that stops at the buffered text still receives the source error", async () => {
  async function* failing() {
    yield t("先");
    yield t("已经");
    throw new Error("upstream");
  }
  const seen: StreamPiece[] = [];
  await assert.rejects(async () => {
    for await (const piece of coalescePieces(failing(), { flushMs: 1000 })) {
      seen.push(piece);
      if (seen.length === 2) break;
    }
  }, /upstream/);
  assert.deepEqual(seen, [t("先"), t("已经")]);
});

test("timed flushes keep working across many waits in one window", async () => {
  const gates = Array.from({ length: 50 }, () => deferred());
  async function* slow() {
    yield t("0");
    for (const [i, gate] of gates.entries()) {
      await gate.promise;
      yield t(String(i % 10));
    }
  }
  const iterator = coalescePieces(slow(), { flushMs: 20 })[Symbol.asyncIterator]();
  assert.deepEqual(await iterator.next(), { done: false, value: t("0") });
  // Pieces arrive one at a time while the window is open; the timer still ends it.
  const flushed = iterator.next();
  for (const gate of gates.slice(0, 10)) {
    gate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
  // The remaining gates are still closed, so only the timer can end this event.
  const first = await bounded(flushed);
  assert.equal(first.done, false);
  assert.ok(first.value.text.length > 0 && "0123456789".startsWith(first.value.text));
  for (const gate of gates.slice(10)) gate.resolve();
  const rest = [first.value.text];
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value.text);
  assert.equal(rest.join(""), "0123456789".repeat(5));
});

test("consumer return closes the source without leaking its pending read", async () => {
  const pending = deferred<IteratorResult<StreamPiece>>();
  let returned = 0;
  const source: AsyncIterable<StreamPiece> = {
    [Symbol.asyncIterator]() {
      let step = 0;
      return {
        next() {
          step += 1;
          return step <= 2 ? Promise.resolve({ done: false, value: t(String(step)) }) : pending.promise;
        },
        async return() {
          returned += 1;
          return { done: true, value: undefined };
        },
      };
    },
  };
  const seen: StreamPiece[] = [];
  for await (const piece of coalescePieces(source, { flushMs: 5 })) {
    seen.push(piece);
    if (seen.length === 2) break;
  }
  assert.deepEqual(seen, [t("1"), t("2")]);
  assert.equal(returned, 1);
});

function chatApp(deltas: string[], streamEventFlushMs?: number) {
  const model = new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunks: [
    { type: "reasoning-start", id: "r" },
    ...deltas.map((delta) => ({ type: "reasoning-delta", id: "r", delta })),
    { type: "reasoning-end", id: "r" },
    { type: "text-start", id: "t" },
    ...deltas.map((delta) => ({ type: "text-delta", id: "t", delta })),
    { type: "text-end", id: "t" },
    { type: "finish", finishReason: { unified: "stop", raw: undefined }, logprobs: undefined, usage: USAGE },
  ] as never }) }) });
  const app = createApp({ model, streamEventFlushMs });
  return () => app.request("/api/v1/tutoring/chat", {
    method: "POST", headers: JSON_HEADERS,
    body: JSON.stringify({ messages: [{ role: "user", content: "开始" }], reasoning: true }),
  });
}
const lines = (text: string) => text.trimEnd().split("\n").map((line) => JSON.parse(line));

test("reasoning chat merges tiny provider deltas into fewer NDJSON events", async () => {
  const deltas = Array.from({ length: 40 }, (_, i) => String(i % 10));
  const joined = deltas.join("");
  // A wide window keeps the split independent of test-runner load; only the type switch flushes.
  const merged = await (await chatApp(deltas, 10_000)()).text();
  assert.deepEqual(lines(merged), [r("0"), r(joined.slice(1)), t(joined)]);

  const perDelta = await (await chatApp(deltas, 0)()).text();
  assert.equal(lines(perDelta).length, 80);
  assert.ok(merged.length * 5 < perDelta.length);
});

test("NDJSON_FLUSH_MS defaults to 50 and accepts 0", () => {
  const base = { LLM_API_KEY: "k", DATABASE_URL: TEST_DATABASE_URL };
  assert.equal(loadConfig(base).NDJSON_FLUSH_MS, 50);
  assert.equal(loadConfig({ ...base, NDJSON_FLUSH_MS: "0" }).NDJSON_FLUSH_MS, 0);
  assert.throws(() => loadConfig({ ...base, NDJSON_FLUSH_MS: "-1" }), /NDJSON_FLUSH_MS/);
});
