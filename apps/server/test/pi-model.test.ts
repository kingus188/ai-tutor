import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { normalizeContext, type AssistantMessage, type AssistantMessageEvent, type Context, type Models } from "@earendil-works/pi-ai";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { ModelProfile } from "../src/config";
import { AppError } from "../src/http/errors";
import { callLabel, createCallLog } from "../src/infra/llm/call-log";
import { createModels } from "../src/infra/llm/models";
import { createTutoringModels, MODEL_REF } from "../src/infra/llm/pi-model";

const USAGE = {
  inputTokens: { total: 8, noCache: 5, cacheRead: 2, cacheWrite: 1 },
  outputTokens: { total: 5, text: 3, reasoning: 2 },
};
const CONTEXT: Context = { messages: [{ role: "user", content: "继续", timestamp: 1 }] };
const text = (delta: string): LanguageModelV4StreamPart => ({ type: "text-delta", id: "t", delta });
const finish = (unified: "stop" | "length" | "tool-calls" = "stop"): LanguageModelV4StreamPart => ({ type: "finish", finishReason: { unified, raw: unified }, usage: USAGE });
function answer(value = "答案"): LanguageModelV4StreamPart[] {
  return [{ type: "text-start", id: "t" }, text(value), { type: "text-end", id: "t" }, finish()];
}
function streamParts(parts: LanguageModelV4StreamPart[]) {
  return { stream: new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) { for (const part of parts) controller.enqueue(part); controller.close(); },
  }) };
}
function mockModel(parts = answer()) {
  return new MockLanguageModelV4({ doStream: async () => streamParts(parts) });
}
function modelRef(models: Models) {
  const model = models.getModel(MODEL_REF.provider, MODEL_REF.modelId);
  assert.ok(model);
  return model;
}
async function collect(models: Models, context: Context = CONTEXT) {
  const stream = models.streamSimple(modelRef(models), context);
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { events, message: await stream.result() };
}
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { resolve, promise };
}
async function bounded<T>(pending: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Provider lifecycle did not settle")), 1500);
    })]);
  } finally { clearTimeout(timer); }
}
function controlledModel() {
  const started = deferred<AbortSignal>();
  const aborted = deferred();
  let controller!: ReadableStreamDefaultController<LanguageModelV4StreamPart>;
  const model = new MockLanguageModelV4({ doStream: async ({ abortSignal }) => {
    assert.ok(abortSignal);
    const signal = abortSignal;
    const stream = new ReadableStream<LanguageModelV4StreamPart>({ start(c) { controller = c; } });
    signal.addEventListener("abort", () => { aborted.resolve(); controller.error(signal.reason); }, { once: true });
    controller.enqueue({ type: "text-start", id: "t" });
    started.resolve(signal);
    return { stream };
  } });
  return { model, started, aborted, text(value: string) { controller.enqueue(text(value)); }, fail(error: Error) { controller.error(error); } };
}

test("a long Retry-After remains cancellable without hitting the provider early", {timeout: 8000}, async () => {
  const provider = new MockLanguageModelV4({doStream: async () => {
    throw new APICallError({message:"overloaded",statusCode:503,responseHeaders:{"retry-after":"120"},url:"https://model.invalid",requestBodyValues:{}});
  }});
  const retry = deferred();
  const models = createTutoringModels(provider, undefined, undefined, () => retry.resolve());
  const controller = new AbortController();
  const stream = models.streamSimple(modelRef(models), CONTEXT, {signal: controller.signal, maxRetries:2});
  await retry.promise;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(provider.doStreamCalls.length, 1);
  controller.abort();
  assert.equal((await bounded(stream.result())).stopReason, "aborted");
  assert.equal(provider.doStreamCalls.length, 1);
});

test("registers one keyless ai-tutor/tutor model and preserves transcript images, systems and final assistant text", async () => {
  const provider = mockModel();
  const models = createTutoringModels(provider, "vision-model");
  assert.deepEqual(MODEL_REF, { provider: "ai-tutor", modelId: "tutor" });
  assert.deepEqual(models.getProviders().map((entry) => entry.id), ["ai-tutor"]);
  assert.deepEqual(models.getModels().map((entry) => entry.id), ["tutor"]);
  assert.equal((await models.getAvailable()).length, 1);
  const history: AssistantMessage = {
    role: "assistant", api: "ai-tutor", provider: "ai-tutor", model: "tutor", timestamp: 3,
    content: [{ type: "thinking", thinking: "private history" }, { type: "text", text: "上轮答案" }],
    stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  const context: Context = { systemPrompt: "教学系统提示", messages: [
    { role: "user", timestamp: 2, content: [{ type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==", mimeType: "image/png" }, { type: "text", text: "原题" }] },
    history, { role: "system", timestamp: 4, content: "使用简洁答案" }, ...CONTEXT.messages,
  ] };
  const { message } = await collect(models, context);
  assert.equal(message.stopReason, "stop", message.errorMessage ?? "expected a completed answer");
  const call = provider.doStreamCalls[0];
  assert.deepEqual(call.providerOptions, callLabel("chat", "vision-model"));
  assert.deepEqual(JSON.parse(JSON.stringify(call.prompt)), [
    { role: "system", content: "教学系统提示" },
    { role: "user", content: [{ type: "file", mediaType: "image/png", data: { type: "data", data: "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==" } }, { type: "text", text: "原题" }] },
    { role: "assistant", content: [{ type: "text", text: "上轮答案" }] },
    { role: "system", content: "使用简洁答案" },
    { role: "user", content: [{ type: "text", text: "继续" }] },
  ]);
  assert.equal(JSON.stringify(call.prompt).includes("private history"), false);
});

test("streams reasoning and text deltas in upstream order without retaining reasoning in any partial or result", async () => {
  const provider = mockModel([
    { type: "reasoning-start", id: "r1" }, { type: "reasoning-delta", id: "r1", delta: "私密思考一" }, { type: "reasoning-end", id: "r1" },
    { type: "text-start", id: "t" }, text("答"),
    { type: "reasoning-start", id: "r2" }, { type: "reasoning-delta", id: "r2", delta: "私密思考二" }, { type: "reasoning-end", id: "r2" },
    text("案"), { type: "text-end", id: "t" }, finish(),
  ]);
  const { events, message } = await collect(createTutoringModels(provider));
  assert.equal(events[0].type, "start");
  assert.equal(events.at(-1)?.type, "done");
  assert.deepEqual(events.flatMap((event) => event.type === "text_delta" || event.type === "thinking_delta" ? [[event.type, event.delta]] : []), [
    ["thinking_delta", "私密思考一"], ["text_delta", "答"], ["thinking_delta", "私密思考二"], ["text_delta", "案"],
  ]);
  for (const event of events) if ("partial" in event) assert.equal(JSON.stringify(event.partial).includes("私密"), false);
  assert.deepEqual(message.content, [{ type: "text", text: "答案" }]);
  assert.deepEqual(message.usage, { input: 5, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 2, totalTokens: 13, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
});

test("stream and streamSimple both call the supplied model and forward sampling and abort options", async () => {
  for (const method of ["stream", "streamSimple"] as const) {
    const provider = mockModel();
    const models = createTutoringModels(provider);
    const signal = new AbortController();
    const stream = models[method](modelRef(models), CONTEXT, { signal: signal.signal, temperature: 0.25, maxTokens: 500 });
    assert.equal((await bounded(stream.result())).stopReason, "stop");
    const call = provider.doStreamCalls[0];
    assert.ok(call.abortSignal);
    assert.equal(call.temperature, 0.25);
    assert.equal(call.maxOutputTokens, 500);
    assert.deepEqual(call.providerOptions, callLabel("chat"));
    assert.equal(provider.doGenerateCalls.length, 0);
    assert.equal(getEventListeners(signal.signal, "abort").length, 0);
  }
});

test("keeps existing router, per-request model selection, call logging, quotas and hot settings", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const profiles: ModelProfile[] = ["a", "b"].map((id) => ({ id, label: id, model: `${id}-upstream`, apiKey: "fixture", apiKeyEnv: "FIXTURE", baseURL: "https://fixture.test/v1", dailyCalls: 3, requestOverrides: { reasoning_effort: "low" } }));
    const providers = new Map(profiles.map((entry) => [entry.id, mockModel(answer(entry.id))]));
    const routed = createModels({ profiles, db, log: createCallLog({ db }), dailyCalls: 4, maxOutputTokens: 73, provider: (entry) => {
      assert.deepEqual(entry.requestOverrides, { reasoning_effort: "low" });
      return providers.get(entry.id)!;
    } });
    const models = createTutoringModels(routed.model);
    assert.deepEqual((await collect(createTutoringModels(routed.model, "b"))).message.content, [{ type: "text", text: "b" }]);
    assert.equal(providers.get("a")!.doStreamCalls.length, 0);
    routed.admin.settings.save({ order: ["b", "a"], disabled: [], fallbackAfterSeconds: 60 }, { id: "admin", name: "admin" });
    assert.deepEqual((await collect(models)).message.content, [{ type: "text", text: "b" }]);
    assert.equal(providers.get("b")!.doStreamCalls[0].maxOutputTokens, 73);
    assert.deepEqual(db.prepare("SELECT operation, model_id, status FROM llm_calls ORDER BY id").all().map((row) => ({ ...row })), [
      { operation: "chat", model_id: "b", status: "ok" }, { operation: "chat", model_id: "b", status: "ok" },
    ]);
    await collect(createTutoringModels(routed.model, "b"));
    const exhausted = await collect(createTutoringModels(routed.model, "b"));
    assert.equal(exhausted.message.stopReason, "error");
    assert.equal("code" in exhausted.message && exhausted.message.code, "LLM_DAILY_LIMIT");
    await collect(createTutoringModels(routed.model, "a"));
    assert.equal((await collect(models)).message.stopReason, "error");
  } finally { db.close(); }
});

test("preserves AppError code, status and public message on setup and midstream errors", async () => {
  const error = new AppError(429, "LLM_DAILY_LIMIT", "今日额度已用完");
  for (const mode of ["setup", "part", "after-text"] as const) {
    const provider = mode === "setup" ? new MockLanguageModelV4({ doStream: async () => { throw error; } }) : mockModel([
      ...(mode === "after-text" ? [{ type: "text-start", id: "t" } as const, text("部分")] : []), { type: "error", error },
    ]);
    const { events, message } = await collect(createTutoringModels(provider));
    assert.equal(message.stopReason, "error");
    assert.equal(message.errorMessage, error.message);
    assert.equal("code" in message && message.code, error.code);
    assert.equal("status" in message && message.status, error.status);
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(events.some((event) => event.type === "done"), false);
    assert.equal(provider.doStreamCalls.length, 1);
  }
});

test("fails empty answers, whitespace, reasoning-only, length, EOF and unsupported tool responses", async () => {
  const cases: LanguageModelV4StreamPart[][] = [
    [finish()], answer("  "),
    [{ type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", delta: "private" }, { type: "reasoning-end", id: "r" }, finish()],
    [...answer().slice(0, -1), finish("length")], answer().slice(0, -1), [],
    [{ type: "tool-call", toolCallId: "tool", toolName: "unexpected", input: "{}" }, finish("tool-calls")],
  ];
  for (const parts of cases) {
    const { events, message } = await collect(createTutoringModels(mockModel(parts)));
    assert.equal(message.stopReason, "error", JSON.stringify(parts));
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(events.some((event) => event.type === "done"), false);
  }
});

test("a 4032x3024 photo can be inspected and answered with no other tutoring tools", async () => {
  const photo = await readFile(new URL("./fixtures/photo-detail.png", import.meta.url));
  const provider = new MockLanguageModelV4({ doStream: [
    streamParts([
      { type: "tool-call", toolCallId: "crop", toolName: "inspect_chat_photo",
        input: JSON.stringify({ photo: 1, box: [400, 400, 600, 600] }) },
      finish("tool-calls"),
    ]),
    streamParts(answer("37 × 14 = 518")),
  ] });
  const { message } = await collect(createTutoringModels(provider), { messages: [
    { role: "user", timestamp: 1, content: [{ type: "image", mimeType: "image/png", data: photo.toString("base64") }] },
  ] });
  assert.equal(message.stopReason, "stop", message.errorMessage ?? "expected a completed answer");
  assert.deepEqual(message.content, [{ type: "text", text: "37 × 14 = 518" }]);
  assert.equal(provider.doStreamCalls.length, 2);
  const [first, second] = provider.doStreamCalls;
  assert.deepEqual(first.tools?.map(tool => tool.name), ["inspect_chat_photo"]);
  const result = second.prompt.find(m => m.role === "tool")?.content[0];
  assert.ok(result?.type === "tool-result" && result.toolCallId === "crop" && result.output.type === "text");
  const followup = second.prompt.at(-1);
  assert.ok(followup?.role === "user");
  const file = followup.content.find(part => part.type === "file");
  assert.ok(file?.data.type === "data" && typeof file.data.data === "string");
  const crop = Buffer.from(file.data.data, "base64");
  assert.deepEqual([crop.readUInt32BE(16), crop.readUInt32BE(20)], [808, 606]);
});

test("rejects tool transcripts explicitly rather than silently dropping tool interactions", async () => {
  const provider = mockModel();
  const context: Context = { messages: [{ role: "toolResult", toolCallId: "x", toolName: "unsupported", content: [], isError: false, timestamp: 1 }] };
  assert.equal((await collect(createTutoringModels(provider), context)).message.stopReason, "error");
  assert.equal(provider.doStreamCalls.length, 0);
});

test("maps actual upstream ReadableStream failures after output to Pi errors", async () => {
  const source = controlledModel();
  const models = createTutoringModels(source.model);
  const stream = models.streamSimple(modelRef(models), CONTEXT);
  const iterator = stream[Symbol.asyncIterator]();
  await bounded(source.started.promise);
  source.text("先到的内容");
  while ((await bounded(iterator.next())).value?.type !== "text_delta") { /* wait for delta */ }
  source.fail(new Error("socket closed"));
  const message = await bounded(stream.result());
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage!, /socket closed/);
});

test("preaborted requests never call the upstream and abort during a stalled read settles promptly", async () => {
  const preaborted = new AbortController();
  preaborted.abort();
  const unused = mockModel();
  const models = createTutoringModels(unused);
  const before = models.streamSimple(modelRef(models), CONTEXT, { signal: preaborted.signal });
  assert.equal((await bounded(before.result())).stopReason, "aborted");
  assert.equal(unused.doStreamCalls.length, 0);
  const source = controlledModel();
  const active = createTutoringModels(source.model);
  const controller = new AbortController();
  const stream = active.streamSimple(modelRef(active), CONTEXT, { signal: controller.signal });
  const upstreamSignal = await bounded(source.started.promise);
  controller.abort();
  assert.equal((await bounded(stream.result())).stopReason, "aborted");
  await bounded(source.aborted.promise);
  assert.equal(upstreamSignal.aborted, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("cancels before asynchronous Models setup reaches the upstream", async () => {
  for (const method of ["stream", "streamSimple"] as const) {
    for (const mode of ["signal", "return"] as const) {
      const provider = mockModel();
      const models = createTutoringModels(provider);
      const controller = new AbortController();
      const stream = models[method](modelRef(models), CONTEXT, { signal: controller.signal });
      if (mode === "signal") controller.abort();
      else await stream[Symbol.asyncIterator]().return!();
      assert.equal((await bounded(stream.result())).stopReason, "aborted");
      assert.equal(provider.doStreamCalls.length, 0);
    }
  }
});

test("consumer return cancels provider and Models streams even before the first read or while next is pending", async () => {
  for (const dispatch of ["provider", "models"] as const) {
    for (const phase of ["before-read", "after-delta", "pending-read"] as const) {
      const source = controlledModel();
      const models = createTutoringModels(source.model);
      const ref = modelRef(models);
      const stream = dispatch === "models" ? models.streamSimple(ref, CONTEXT) : models.getProvider(MODEL_REF.provider)!.streamSimple(ref, normalizeContext(CONTEXT));
      const iterator = stream[Symbol.asyncIterator]();
      await bounded(source.started.promise);
      let next: PromiseLike<IteratorResult<AssistantMessageEvent>> | undefined;
      if (phase !== "before-read") {
        source.text("hello");
        while ((await bounded(iterator.next())).value?.type !== "text_delta") { /* wait for delta */ }
        if (phase === "pending-read") next = iterator.next();
      }
      assert.ok(iterator.return);
      await bounded(iterator.return());
      await bounded(source.aborted.promise);
      assert.equal((await bounded(stream.result())).stopReason, "aborted");
      if (next) assert.deepEqual(await bounded(next), { done: true, value: undefined });
    }
  }
});
