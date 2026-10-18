import assert from "node:assert/strict";
import { test } from "node:test";
import { API_PREFIX } from "@ai-tutor/shared";
import { imageDataUrlSchema } from "@ai-tutor/shared/schemas";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { AppError } from "../src/http/errors";
import { createSealer } from "../src/infra/crypto/sealer";
import { createProblemService } from "../src/modules/problem/problem.service";

const SECRET = "synthetic-contract-test-secret";
const IMAGE = "data:image/png;base64,QUJD";
const RECOGNIZED = "<subject>数学</subject><question>Synthetic question?</question>";
const SOLVED = "<answer>synthetic answer</answer><steps>synthetic steps</steps><points>synthetic points</points>";
const OUTPUT = RECOGNIZED + SOLVED;
const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const PATHS = ["/problems/recognize", "/problems/solve"] as const;
type Path = (typeof PATHS)[number];
type GenerateCall = MockLanguageModelV4["doGenerateCalls"][number];

function validBody(path: Path) {
  return path.endsWith("recognize") ? { text: "Synthetic question?" } : { subject: "数学", question: "Synthetic question?" };
}

function setup(generate: (call: GenerateCall) => Promise<string> = async () => OUTPUT) {
  const model = new MockLanguageModelV4({
    doGenerate: async (call) => {
      call.abortSignal?.throwIfAborted();
      return {
        content: [{ type: "text", text: await generate(call) }],
        finishReason: { unified: "stop", raw: undefined },
        usage: USAGE,
        warnings: [],
      };
    },
  });
  const sealer = createSealer(SECRET);
  const app = createApp({ model, sealer });
  const rawPost = (path: Path, body: BodyInit, init: RequestInit = {}) =>
    app.request(`${API_PREFIX}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      ...init,
    });
  const post = (path: Path, body: unknown, signal?: AbortSignal) => rawPost(path, JSON.stringify(body), { signal });
  return { model, sealer, post, rawPost };
}

async function errorResponse(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.match(response.headers.get("content-type")!, /^application\/json/);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.deepEqual(Object.keys(body.error).sort(), ["code", "message"]);
  assert.equal(body.error.code, code);
  assert.equal(typeof body.error.message, "string");
  assert.ok(body.error.message.length > 0);
  return body;
}

function promptParts(call: GenerateCall) {
  const content = call.prompt[0].content;
  return typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("recognition trims text, counts Unicode code points and returns only recognized fields", async () => {
  const { post, model } = setup();
  const text = "😀".repeat(2_000);
  const response = await post(PATHS[0], { text: `  ${text}\n`, ignored: "not forwarded" });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type")!, /^application\/json/);
  assert.deepEqual(await response.json(), { subject: "数学", question: "Synthetic question?" });
  const parts = promptParts(model.doGenerateCalls[0]);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].type, "text");
  assert.ok("text" in parts[0] && parts[0].text.endsWith(`学生输入的题目：\n${text}`));
  assert.ok(!JSON.stringify(parts).includes("not forwarded"));
});

test("recognition accepts all image prefixes at the field limit and forwards image bytes", async (t) => {
  for (const media of ["jpeg", "png", "webp"]) {
    await t.test(media, async () => {
      const { post, model } = setup();
      const prefix = `data:image/${media};base64,`;
      const image = prefix + "A".repeat(6_000_000 - prefix.length);
      const response = await post(PATHS[0], { image, text: " \n " });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { subject: "数学", question: "Synthetic question?" });
      const parts = promptParts(model.doGenerateCalls[0]);
      assert.deepEqual(parts.map((part) => part.type), ["file", "text"]);
      assert.equal(parts[0].type, "file");
      if (parts[0].type === "file") {
        assert.equal(parts[0].mediaType, `image/${media}`);
        assert.equal(parts[0].data.type, "data");
        assert.ok(parts[0].data.type === "data" && parts[0].data.data === image.slice(prefix.length));
      }
      assert.ok("text" in parts[1] && parts[1].text.includes("不要解题"));
    });
  }
  // The schema deliberately validates prefix/length, not base64 decoding or pixels.
  assert.equal(imageDataUrlSchema.safeParse("data:image/png;base64,not valid base64!").success, true);
});

test("recognition rejects invalid inputs before model generation", async (t) => {
  const invalid = [
    ["missing inputs", {}], ["blank text", { text: " \n " }], ["both inputs", { text: "Q", image: IMAGE }],
    ["null body", null], ["array body", []], ["string body", "Q"],
    ["null text", { text: null }], ["number text", { text: 1 }], ["object text", { text: {} }],
    ["null image", { image: null }], ["number image", { image: 1 }], ["empty image", { text: "Q", image: "" }],
    ["text over limit", { text: "😀".repeat(2_000) + "a" }],
    ["image over limit", { image: "data:image/png;base64," + "A".repeat(6_000_001 - "data:image/png;base64,".length) }],
    ["unsupported image", { image: "data:image/gif;base64,QUJD" }],
    ["uppercase prefix", { image: "data:image/PNG;base64,QUJD" }],
    ["image URL", { image: "https://example.invalid/image.png" }],
  ] as const;
  for (const [name, body] of invalid) {
    await t.test(name, async () => {
      const { post, model } = setup();
      await errorResponse(await post(PATHS[0], body), 400, "INVALID_REQUEST");
      assert.equal(model.doGenerateCalls.length, 0);
    });
  }
  const { post } = setup();
  assert.equal((await post(PATHS[0], { text: "", image: IMAGE })).status, 200);
});

test("solve keeps subject, trims question and seals only the specified state", async () => {
  const { post, model } = setup();
  const subject = "😀".repeat(20);
  const question = "😀".repeat(4_000);
  const response = await post(PATHS[1], { subject, question: `\n${question} `, ignored: "not forwarded" });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type")!, /^application\/json/);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ["token"]);
  assert.equal(typeof body.token, "string");
  for (const plaintext of ["synthetic answer", "synthetic steps", "synthetic points", SECRET]) {
    assert.ok(!JSON.stringify(body).includes(plaintext));
  }
  // A newly created sealer represents restarting with the same configured secret.
  assert.deepEqual(createSealer(SECRET).unseal(body.token), {
    subject, question, answer: "synthetic answer", steps: "synthetic steps", points: "synthetic points",
  });
  const parts = promptParts(model.doGenerateCalls[0]);
  assert.equal(parts.length, 1);
  assert.ok("text" in parts[0] && parts[0].text.includes(`题目：\n${question}\n`));
  assert.ok(!JSON.stringify(parts).includes("not forwarded"));

  const otherService = createProblemService({ model, sealer: createSealer("different synthetic secret") });
  assert.throws(() => otherService.openSolution(body.token), (error: unknown) =>
    error instanceof AppError && error.status === 400 && error.code === "PROBLEM_TOKEN_INVALID");
  const sameService = createProblemService({ model, sealer: createSealer(SECRET) });
  const bytes = Buffer.from(body.token, "base64url");
  bytes[bytes.length - 1] ^= 1;
  assert.throws(() => sameService.openSolution(bytes.toString("base64url")), (error: unknown) =>
    error instanceof AppError && error.code === "PROBLEM_TOKEN_INVALID");
});

test("solve accepts empty/non-enum subjects and forwards an optional original image", async (t) => {
  for (const subject of ["", "  custom subject  "]) {
    await t.test(JSON.stringify(subject), async () => {
      const { post, model, sealer } = setup();
      const image = "data:image/png;base64," + "A".repeat(6_000_000 - "data:image/png;base64,".length);
      const response = await post(PATHS[1], { subject, question: "Q", image });
      assert.equal(response.status, 200);
      const { token } = await response.json();
      assert.equal(sealer.unseal<{ subject: string }>(token).subject, subject);
      const parts = promptParts(model.doGenerateCalls[0]);
      assert.deepEqual(parts.map((part) => part.type), ["file", "text"]);
      assert.equal(parts[0].type, "file");
      if (parts[0].type === "file") {
        assert.equal(parts[0].mediaType, "image/png");
        assert.equal(parts[0].data.type, "data");
        assert.ok(parts[0].data.type === "data" && parts[0].data.data === image.split(",")[1]);
      }
      assert.ok("text" in parts[1] && parts[1].text.includes("以原图为准"));
    });
  }
});

test("solve rejects invalid fields before model generation", async (t) => {
  const valid = { subject: "数学", question: "Q" };
  const invalid = [
    ["missing fields", {}], ["missing subject", { question: "Q" }], ["missing question", { subject: "数学" }],
    ["null body", null], ["array body", []], ["string body", "Q"],
    ["null subject", { ...valid, subject: null }], ["numeric subject", { ...valid, subject: 1 }],
    ["null question", { ...valid, question: null }], ["array question", { ...valid, question: [] }],
    ["blank question", { ...valid, question: " \n " }], ["long subject", { ...valid, subject: "😀".repeat(21) }],
    ["long question", { ...valid, question: "😀".repeat(4_000) + "a" }],
    ["null image", { ...valid, image: null }], ["numeric image", { ...valid, image: 1 }],
    ["unsupported image", { ...valid, image: "data:image/gif;base64,QUJD" }],
    ["long image", { ...valid, image: "data:image/png;base64," + "A".repeat(6_000_001 - "data:image/png;base64,".length) }],
  ] as const;
  for (const [name, body] of invalid) {
    await t.test(name, async () => {
      const { post, model } = setup();
      await errorResponse(await post(PATHS[1], body), 400, "INVALID_REQUEST");
      assert.equal(model.doGenerateCalls.length, 0);
    });
  }
});

test("both endpoints reject malformed JSON without calling the model", async () => {
  for (const path of PATHS) {
    for (const body of ["{", "", "undefined"]) {
      const { rawPost, model } = setup();
      await errorResponse(await rawPost(path, body), 400, "INVALID_REQUEST");
      assert.equal(model.doGenerateCalls.length, 0);
    }
  }
});

test("8 MiB body limit is inclusive for known-length and streamed JSON on both endpoints", async (t) => {
  const limit = 8 * 1024 * 1024;
  for (const path of PATHS) {
    for (const streaming of [false, true]) {
      for (const extra of [0, 1]) {
        await t.test(`${path} ${streaming ? "streamed" : "content-length"} ${extra ? "over" : "at"} limit`, async () => {
          const { rawPost, model } = setup();
          const base = JSON.stringify({ ...validBody(path), padding: "" });
          const body = base.slice(0, -2) + "A".repeat(limit + extra - Buffer.byteLength(base)) + '"}';
          assert.equal(Buffer.byteLength(body), limit + extra);
          let response: Response;
          if (streaming) {
            const bytes = new TextEncoder().encode(body);
            let offset = 0;
            const stream = new ReadableStream<Uint8Array>({
              pull(controller) {
                if (offset === bytes.length) return controller.close();
                const next = Math.min(offset + 64 * 1024, bytes.length);
                controller.enqueue(bytes.subarray(offset, next));
                offset = next;
              },
            });
            const init: RequestInit & { duplex: "half" } = { duplex: "half" };
            response = await rawPost(path, stream, init);
          } else {
            response = await rawPost(path, body, {
              headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) },
            });
          }
          if (extra) {
            await errorResponse(response, 413, "PAYLOAD_TOO_LARGE");
            assert.equal(model.doGenerateCalls.length, 0);
          } else {
            assert.equal(response.status, 200);
            await response.json();
            assert.equal(model.doGenerateCalls.length, 1);
          }
        });
      }
    }
  }
});

test("recognition and solving keep business and upstream errors distinct", async (t) => {
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  for (const [text, expectedMessage] of [
    ["<error>Synthetic unreadable photo</error>", "Synthetic unreadable photo"],
    ["<subject>数学</subject>", "没能识别出题目，请换个角度重新拍一张"],
    ["<question>   </question>", "没能识别出题目，请换个角度重新拍一张"],
  ]) {
    const { post } = setup(async () => text);
    const body = await errorResponse(await post(PATHS[0], validBody(PATHS[0])), 422, "PROBLEM_UNRECOGNIZED");
    assert.equal(body.error.message, expectedMessage);
  }
  for (const text of [RECOGNIZED, "<answer> </answer>"]) {
    const { post } = setup(async () => text);
    await errorResponse(await post(PATHS[1], validBody(PATHS[1])), 502, "SOLVE_FAILED");
  }
  for (const path of PATHS) {
    const { post } = setup(async () => { throw new Error(`internal upstream marker ${SECRET} ${SOLVED}`); });
    const body = await errorResponse(await post(path, validBody(path)), 502, "LLM_UNAVAILABLE");
    assert.equal(body.error.message, "AI 服务暂时不可用，请稍后再试");
    for (const internal of [SECRET, "internal upstream marker", "synthetic answer", "stack"]) {
      assert.ok(!JSON.stringify(body).includes(internal));
    }
  }
});

test("both JSON endpoints pass pre-aborted signals and do not log cancellation as failure", async (t) => {
  const errors: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
  for (const path of PATHS) {
    const { post, model } = setup();
    const controller = new AbortController();
    controller.abort();
    await errorResponse(await post(path, validBody(path), controller.signal), 400, "REQUEST_CANCELLED");
    assert.equal(model.doGenerateCalls.at(-1)?.abortSignal?.aborted, true);
  }
  assert.deepEqual(errors, []);
});

test("aborting one stalled JSON call leaves a concurrent call unaffected on both endpoints", { timeout: 5_000 }, async (t) => {
  const errors: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
  for (const path of PATHS) {
    const started = deferred<AbortSignal>();
    const survivorStarted = deferred<AbortSignal>();
    const release = deferred<string>();
    let calls = 0;
    const { post } = setup(async ({ abortSignal }) => {
      assert.ok(abortSignal);
      calls += 1;
      if (calls !== 1) {
        survivorStarted.resolve(abortSignal);
        return release.promise;
      }
      started.resolve(abortSignal);
      return new Promise<string>((_resolve, reject) => {
        abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
      });
    });
    const controller = new AbortController();
    const cancelled = post(path, validBody(path), controller.signal);
    try {
      const signal = await started.promise;
      const surviving = post(path, validBody(path));
      const survivorSignal = await survivorStarted.promise;
      controller.abort();
      await errorResponse(await cancelled, 400, "REQUEST_CANCELLED");
      assert.equal(signal.aborted, true);
      assert.notEqual(survivorSignal, signal);
      assert.equal(survivorSignal.aborted, false);
      release.resolve(OUTPUT);
      const response = await surviving;
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.deepEqual(Object.keys(body).sort(), path.endsWith("recognize") ? ["question", "subject"] : ["token"]);
    } finally {
      controller.abort();
      release.resolve(OUTPUT);
    }
  }
  assert.deepEqual(errors, []);
});
