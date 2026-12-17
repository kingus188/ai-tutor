import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
import { APICallError, generateText, streamText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { JSON_HEADERS } from "./test-app";
import { loadConfig, type ModelProfile } from "../src/config";
import { callLabel, createCallLog } from "../src/infra/llm/call-log";
import { createModelSettings } from "../src/infra/llm/model-settings";
import { createModels } from "../src/infra/llm/models";
import { testDatabase, TEST_STORAGE_ENV } from "./support/database";

const base = { ...TEST_STORAGE_ENV };
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const finishReason = { unified: "stop", raw: undefined } as const;
const httpError = (status: number) => new APICallError({ message: "provider failure", url: "https://provider.test", requestBodyValues: {}, statusCode: status, isRetryable: false });
const profile = (id: string, extra: Partial<ModelProfile> = {}): ModelProfile => ({ id, label: id, model: `${id}-model`, baseURL: "https://provider.test/v1", apiKey: "k", apiKeyEnv: "LLM_API_KEY", ...extra });

type Behaviour = { kind: "ok"; text?: string } | { kind: "throw"; status?: number } | { kind: "error-part" } | { kind: "silent" } | { kind: "fail-after-output" };

function provider(id: string, behaviour: () => Behaviour, events: string[]) {
  return new MockLanguageModelV4({
    modelId: `${id}-model`,
    doGenerate: async () => {
      const b = behaviour(); events.push(`${id}:generate:${b.kind}`);
      if (b.kind === "throw") throw httpError(b.status ?? 503);
      return { content: [{ type: "text", text: `${id} answer` }], finishReason, usage, warnings: [] };
    },
    doStream: async ({ abortSignal }) => {
      const b = behaviour(); events.push(`${id}:stream:${b.kind}`);
      if (b.kind === "throw") throw httpError(b.status ?? 503);
      return { stream: new ReadableStream({
        start(c) {
          abortSignal?.addEventListener("abort", () => { events.push(`${id}:aborted`); try { c.error(abortSignal.reason); } catch {} });
          c.enqueue({ type: "stream-start", warnings: [] });
          if (b.kind === "silent") return;
          if (b.kind === "error-part") { c.enqueue({ type: "error", error: httpError(500) }); return; }
          c.enqueue({ type: "text-start", id: "t" });
          c.enqueue({ type: "text-delta", id: "t", delta: b.kind === "ok" ? (b.text ?? `${id} answer`) : "partial" });
          if (b.kind === "fail-after-output") { setTimeout(() => c.error(httpError(502)), 20); return; } // 同步 error 会清掉已排队的输出
          c.enqueue({ type: "text-end", id: "t" });
          c.enqueue({ type: "finish", finishReason, usage });
          c.close();
        },
        cancel() { events.push(`${id}:cancelled`); },
      }) };
    },
  });
}

async function fixture(t: TestContext, ids: string[], behaviours: Record<string, () => Behaviour>, options: { profiles?: ModelProfile[] } = {}) {
  const db = await testDatabase(t);
  const log = createCallLog({ db });
  const events: string[] = [];
  const models = await createModels({
    profiles: options.profiles ?? ids.map((id) => profile(id)), db, log, maxOutputTokens: 4096,
    provider: (p) => provider(p.id, behaviours[p.id]!, events),
  });
  const calls = async () => { await log.flush(); return (await db.query<{ model_id: string; status: string; error: string; attempt: number }>("SELECT model_id, status, error, attempt FROM llm_calls ORDER BY id")).map((r) => `${r.model_id}#${r.attempt}:${r.status}${r.error ? `:${r.error}` : ""}`); };
  const admin = { id: "admin-id", name: "管理员" };
  const set = (order: string[], disabled: string[] = [], fallbackAfterSeconds = 60) => models.admin.settings.save({ order, disabled, fallbackAfterSeconds }, admin);
  return { db, models, events, calls, set };
}

test("config keeps the single-model variables and parses LLM_MODELS profiles", async (t) => {
  const single = loadConfig({ ...base, LLM_API_KEY: "key", LLM_MODEL: "qwen3-vl-plus" }).LLM_MODEL_PROFILES;
  assert.deepEqual(single, [{ id: "default", label: "qwen3-vl-plus", model: "qwen3-vl-plus", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKey: "key", apiKeyEnv: "LLM_API_KEY" }]);
  assert.throws(() => loadConfig(base), /LLM_API_KEY: 缺少 LLM_API_KEY/);
  const models = JSON.stringify([
    { id: "qwen", label: "通义", model: "qwen3-vl-plus" },
    { id: "doubao", model: "doubao-vision", baseURL: "https://ark.example.test/api/v3", apiKeyEnv: "DOUBAO_KEY" },
  ]);
  const parsed = loadConfig({ ...base, LLM_API_KEY: "qwen-key", DOUBAO_KEY: "doubao-key", LLM_MODELS: models }).LLM_MODEL_PROFILES;
  assert.deepEqual(parsed.map((p) => [p.id, p.label, p.baseURL, p.apiKey]), [
    ["qwen", "通义", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-key"],
    ["doubao", "doubao", "https://ark.example.test/api/v3", "doubao-key"],
  ]);
  // The daily quota is gone: a deployment that still sets one is told so, not silently uncapped.
  assert.throws(() => loadConfig({ ...base, LLM_API_KEY: "k", LLM_MODELS: JSON.stringify([{ id: "a", model: "m", dailyCalls: 200 }]) }), /LLM_MODELS: dailyCalls 已移除/);
  assert.throws(() => loadConfig({ ...base, LLM_API_KEY: "k", LLM_DAILY_CALL_LIMIT: "1000" }), /LLM_DAILY_CALL_LIMIT: 已移除/);
  // 只用各自 apiKeyEnv 时可以不配 LLM_API_KEY
  assert.equal(loadConfig({ ...base, K: "x", LLM_MODELS: JSON.stringify([{ id: "a", model: "m", apiKeyEnv: "K" }]) }).LLM_MODEL_PROFILES.length, 1);
  for (const [value, pattern] of [
    ["not json", /不是合法的 JSON/], ["[]", /至少配置一个模型/], [JSON.stringify([{ id: "A", model: "m" }]), /id/],
    [JSON.stringify([{ id: "a", model: "m" }, { id: "a", model: "n" }]), /重复/], [JSON.stringify([{ id: "a", model: "m", apiKeyEnv: "MISSING" }]), /MISSING 未设置/],
    [JSON.stringify([{ id: "a", model: "m", apiKey: "inline" }]), /LLM_MODELS/],
  ] as const) assert.throws(() => loadConfig({ ...base, LLM_API_KEY: "k", LLM_MODELS: value }), pattern);
});

test("settings normalise removed and new models, validate saves and keep an audit trail", async (t) => {
  const db = await testDatabase(t);
  let time = Date.UTC(2026, 9, 25);
  const first = await createModelSettings({ db, ids: ["a", "b", "c"], now: () => time });
  assert.deepEqual(first.get(), { order: ["a", "b", "c"], disabled: [], fallbackAfterSeconds: 60, updatedAt: null, updatedBy: null });
  for (const input of [
    { order: ["a", "b"], disabled: [], fallbackAfterSeconds: 60 }, { order: ["a", "a", "b"], disabled: [], fallbackAfterSeconds: 60 },
    { order: ["a", "b", "x"], disabled: [], fallbackAfterSeconds: 60 }, { order: ["a", "b", "c"], disabled: ["x"], fallbackAfterSeconds: 60 },
    { order: ["a", "b", "c"], disabled: ["a", "b", "c"], fallbackAfterSeconds: 60 },
  ]) await assert.rejects(first.save(input, { id: "u", name: "管理员" }), { code: "INVALID_REQUEST" });
  time += 1000;
  await first.save({ order: ["c", "a", "b"], disabled: ["a"], fallbackAfterSeconds: 20 }, { id: "u", name: "管理员" });
  assert.deepEqual(first.candidates().map(entry => entry.id), ["c", "b"]);
  assert.deepEqual((await first.audit()).map((entry) => [entry.actor, entry.before.order, entry.after.order, entry.after.disabled]), [["管理员", ["a", "b", "c"], ["c", "a", "b"], ["a"]]]);
  // 重启后读取已保存设置；环境变量删掉 c、新增 d
  const reopened = await createModelSettings({ db, ids: ["a", "b", "d"] });
  assert.deepEqual(reopened.get(), { order: ["a", "b", "d"], disabled: ["a"], fallbackAfterSeconds: 20, updatedAt: new Date(time).toISOString(), updatedBy: "管理员" });
  assert.deepEqual(reopened.candidates().map(entry => entry.id), ["b", "d"]);
  // 剩下的全被停用时不停服
  const onlyA = await createModelSettings({ db, ids: ["a"] });
  assert.deepEqual(onlyA.candidates().map(entry => entry.id), ["a"]);
});

test("an audit write failure rolls back the model settings", async (t) => {
  const db = await testDatabase(t);
  const ids = ["a", "b"];
  const settings = await createModelSettings({ db, ids });
  const actor = { id: "operator", name: "operator" };
  const original = await settings.save({ order: ids, disabled: [], fallbackAfterSeconds: 60 }, actor);
  await db.run(`CREATE FUNCTION reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'audit unavailable'; END $$`);
  await db.run(`CREATE TRIGGER reject_audit BEFORE INSERT ON llm_model_settings_audit
    FOR EACH ROW EXECUTE FUNCTION reject_audit()`);

  const change = { order: ["b", "a"], disabled: ["a"], fallbackAfterSeconds: 30 };
  await assert.rejects(settings.save(change, actor), /audit unavailable/);
  assert.deepEqual(settings.get(), original);
  assert.deepEqual((await createModelSettings({ db, ids })).get(), original);
  assert.equal((await settings.audit()).length, 1);

  await db.run("DROP TRIGGER reject_audit ON llm_model_settings_audit");
  assert.deepEqual((await settings.save(change, actor)).order, change.order);
  assert.equal((await settings.audit()).length, 2);
});

test("generate falls back on provider errors in priority order and logs each attempt", async (t) => {
  const f = await fixture(t, ["qwen", "doubao", "glm"], { qwen: () => ({ kind: "throw" }), doubao: () => ({ kind: "throw", status: 429 }), glm: () => ({ kind: "ok" }) });
  const result = await generateText({ model: f.models.model, prompt: "x", maxRetries: 0, providerOptions: callLabel("recognize") });
  assert.equal(result.text, "glm answer");
  assert.deepEqual((await f.calls()), ["qwen#1:error:http_503", "doubao#2:error:http_429", "glm#3:ok"]);
  // 调整优先级并停用 glm，立即生效
  await f.set(["glm", "doubao", "qwen"], ["glm"]);
  await assert.rejects(generateText({ model: f.models.model, prompt: "x", maxRetries: 0 }), (error: unknown) => APICallError.isInstance(error) && error.statusCode === 503);
  assert.deepEqual((await f.calls()).slice(3), ["doubao#1:error:http_429", "qwen#2:error:http_503"]);
});

test("streams fall back on errors before first output but never after output starts", async (t) => {
  const f = await fixture(t, ["qwen", "doubao"], { qwen: () => ({ kind: "throw" }), doubao: () => ({ kind: "ok" }) });
  assert.equal(await streamText({ model: f.models.model, prompt: "x" }).text, "doubao answer");
  const errorPart = await fixture(t, ["qwen", "doubao"], { qwen: () => ({ kind: "error-part" }), doubao: () => ({ kind: "ok" }) });
  assert.equal(await streamText({ model: errorPart.models.model, prompt: "x" }).text, "doubao answer");
  assert.deepEqual((await errorPart.calls()), ["qwen#1:error:http_500", "doubao#2:ok"]);
  assert.ok(errorPart.events.includes("qwen:aborted") || errorPart.events.includes("qwen:cancelled"));
  const started = await fixture(t, ["qwen", "doubao"], { qwen: () => ({ kind: "fail-after-output" }), doubao: () => ({ kind: "ok" }) });
  const reader = streamText({ model: started.models.model, prompt: "x", maxRetries: 0, onError: () => {} });
  let text = "";
  // 已经开始输出后的错误照常抛给下游（对话接口会追加中断提示），不再换模型
  await assert.rejects(async () => { for await (const part of reader.fullStream) if (part.type === "text-delta") text += part.text; }, (error: unknown) => APICallError.isInstance(error) && error.statusCode === 502);
  assert.equal(text, "partial");
  assert.deepEqual(started.events, ["qwen:stream:fail-after-output"]);
});

test("a silent model is abandoned after the configured wait, but the last model is never cut off", async (t) => {
  const f = await fixture(t, ["qwen", "doubao"], { qwen: () => ({ kind: "silent" }), doubao: () => ({ kind: "ok" }) });
  await f.set(["qwen", "doubao"], [], 1);
  const started = Date.now();
  assert.equal(await streamText({ model: f.models.model, prompt: "x", providerOptions: callLabel("chat") }).text, "doubao answer");
  assert.ok(Date.now() - started >= 950);
  assert.deepEqual((await f.calls()), ["qwen#1:error:timeout", "doubao#2:ok"]);
  assert.ok(f.events.includes("qwen:cancelled"));
  // 只剩一个模型时不设等待；0 秒表示只在出错时切换
  const solo = await fixture(t, ["qwen"], { qwen: () => ({ kind: "silent" }) });
  await solo.set(["qwen"], [], 1);
  const controller = new AbortController();
  const pending = Promise.resolve(streamText({ model: solo.models.model, prompt: "x", abortSignal: controller.signal, onError: () => {} }).consumeStream()).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.deepEqual((await solo.calls()), []);
  controller.abort(); await pending;
  const disabledWait = await fixture(t, ["qwen", "doubao"], { qwen: () => ({ kind: "silent" }), doubao: () => ({ kind: "ok" }) });
  await disabledWait.set(["qwen", "doubao"], [], 0);
  const waitController = new AbortController();
  const waiting = Promise.resolve(streamText({ model: disabledWait.models.model, prompt: "x", abortSignal: waitController.signal, onError: () => {} }).consumeStream()).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.deepEqual(disabledWait.events, ["qwen:stream:silent"]);
  waitController.abort(); await waiting;
  assert.deepEqual((await disabledWait.calls()), ["qwen#1:cancelled:cancelled"]);
});

test("there is no daily quota: calls keep going to the first model", async (t) => {
  const f = await fixture(t, ["qwen", "doubao"], { qwen: () => ({ kind: "ok" }), doubao: () => ({ kind: "ok" }) });
  for (let i = 0; i < 5; i++) assert.equal((await generateText({ model: f.models.model, prompt: "x", maxRetries: 0 })).text, "qwen answer");
  assert.deepEqual(f.events, Array(5).fill("qwen:generate:ok"));
});

test("caller cancellation stops routing instead of trying the next model", async (t) => {
  const f = await fixture(t, ["qwen", "doubao"], { qwen: () => ({ kind: "silent" }), doubao: () => ({ kind: "ok" }) });
  const controller = new AbortController();
  const pending = Promise.resolve(streamText({ model: f.models.model, prompt: "x", abortSignal: controller.signal, onError: () => {} }).consumeStream()).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort(); await pending;
  assert.deepEqual(f.events.filter((e) => e.includes(":stream:")), ["qwen:stream:silent"]);
  assert.deepEqual((await f.calls()), ["qwen#1:cancelled:cancelled"]);
});

test("private model endpoints show profiles without keys, save settings with audit, and test one model", async (t) => {
  const db = await testDatabase(t);
  const log = createCallLog({ db });
  const events: string[] = [];
  const models = await createModels({ profiles: [profile("qwen", { apiKey: "SECRET-KEY-qwen" }), profile("doubao", { apiKeyEnv: "DOUBAO_KEY", apiKey: "SECRET-KEY-doubao" })], db, log, maxOutputTokens: 4096,
    provider: (p) => provider(p.id, () => (p.id === "qwen" ? { kind: "ok", text: "2" } : { kind: "throw", status: 401 }), events) });
  const app = createApp({ model: models.model, llmAdmin: { log, models: models.admin } });
  const request = (path: string, method = "GET", body?: unknown) => app.request(`/api/v1${path}`, { method, headers: JSON_HEADERS, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  try {
    const view = await request("/llm/models");
    const text = await view.text();
    assert.doesNotMatch(text, /SECRET-KEY/);
    const body = JSON.parse(text);
    assert.deepEqual(body.profiles, [
      { id: "qwen", label: "qwen", model: "qwen-model", baseURL: "https://provider.test/v1", apiKeyEnv: "LLM_API_KEY", supportedReasoningEfforts: [] },
      { id: "doubao", label: "doubao", model: "doubao-model", baseURL: "https://provider.test/v1", apiKeyEnv: "DOUBAO_KEY", supportedReasoningEfforts: [] },
    ]);
    assert.equal(body.maxFallbackAfterSeconds, 90);
    for (const invalid of [{ order: ["qwen"], disabled: [], fallbackAfterSeconds: 30 }, { order: ["doubao", "qwen"], disabled: [], fallbackAfterSeconds: 91 }, { order: ["doubao", "qwen"], disabled: ["doubao", "qwen"], fallbackAfterSeconds: 30 }, { order: ["doubao", "qwen"], disabled: [], fallbackAfterSeconds: 30, extra: 1 }])
      assert.equal((await request("/llm/models/settings", "PUT", invalid)).status, 400);
    const saved = await (await request("/llm/models/settings", "PUT", { order: ["doubao", "qwen"], disabled: [], fallbackAfterSeconds: 30 })).json();
    assert.deepEqual([saved.settings.order, saved.settings.fallbackAfterSeconds, saved.settings.updatedBy, saved.audit[0].actor], [["doubao", "qwen"], 30, "operator", "operator"]);
    // 新顺序立即生效：doubao 401 后由 qwen 兜底
    const chat = await request("/tutoring/chat", "POST", { messages: [{ role: "user", content: "1+1" }] });
    assert.equal(await chat.text(), "2");
    const ok = await (await request("/llm/models/qwen/test", "POST", {})).json();
    assert.deepEqual([ok.ok, ok.error, ok.reply, typeof ok.firstOutputMs], [true, "", "2", "number"]);
    const failed = await (await request("/llm/models/doubao/test", "POST", {})).json();
    assert.deepEqual([failed.ok, failed.error], [false, "http_401"]);
    assert.equal((await request("/llm/models/nope/test", "POST", {})).status, 404);
    // 测试不走兜底，并标注为后台测试
    await log.flush();
    const rows = await db.query<{ operation: string; model_id: string; status: string }>("SELECT operation, model_id, status FROM llm_calls ORDER BY id");
    assert.deepEqual(rows.map((r) => `${r.operation}:${r.model_id}:${r.status}`), ["chat:doubao:error", "chat:qwen:ok", "admin-test:qwen:ok", "admin-test:doubao:error"]);
  } finally { await db.close(); }
});

test("callers can pin one enabled model by id; it never falls back and unknown ids cost nothing", async (t) => {
  const f = await fixture(t, ["qwen", "doubao", "glm"], { qwen: () => ({ kind: "ok", text: "qwen answer" }), doubao: () => ({ kind: "throw", status: 503 }), glm: () => ({ kind: "ok" }) });
  await f.set(["qwen", "doubao", "glm"], ["glm"]);
  const app = createApp({ model: f.models.model, modelCatalog: f.models.catalog });
  const post = (path: string, body: unknown) => app.request(`/api/v1${path}`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
  const messages = [{ role: "user", content: "1+1" }];

  const catalog = await app.request("/api/v1/models");
  assert.equal(catalog.headers.get("cache-control"), "no-store");
  assert.deepEqual(await catalog.json(), { models: [{ id: "qwen", label: "qwen" }, { id: "doubao", label: "doubao" }] });

  // 默认按优先级；指定 doubao 时即使失败也不换成 qwen
  assert.equal(await (await post("/tutoring/chat", { messages })).text(), "qwen answer");
  const pinned = await post("/tutoring/chat", { messages, model: "doubao" });
  assert.equal(pinned.status, 502);
  assert.equal((await pinned.json()).error.code, "LLM_UNAVAILABLE");
  const recognized = await post("/problems/recognize", { text: "1+1", model: "qwen" });
  assert.equal(recognized.status, 422); // mock 回答不是识题格式，但确实只调用了 qwen
  assert.equal((await post("/problems/solve", { subject: "数学", question: "1+1", model: "doubao" })).status, 502);

  const before = f.events.length;
  for (const model of ["glm", "nope"]) for (const [path, body] of [["/tutoring/chat", { messages, model }], ["/problems/recognize", { text: "1+1", model }], ["/problems/solve", { subject: "数学", question: "1+1", model }]] as const) {
    const response = await post(path, body);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "MODEL_UNAVAILABLE");
  }
  for (const model of ["Qwen", "qwen model", "", 1]) assert.equal((await post("/tutoring/chat", { messages, model })).status, 400);
  assert.equal(f.events.length, before, "rejected models never reach a provider");
  assert.deepEqual((await f.calls()), ["qwen#1:ok", "doubao#1:error:http_503", "qwen#1:ok", "doubao#1:error:http_503"]);
});

test("the public model list is empty when the app has no catalog", async (t) => {
  const app = createApp({ model: new MockLanguageModelV4() });
  assert.deepEqual(await (await app.request("/api/v1/models")).json(), { models: [] });
});

test("chat and worksheet routes are independently persistent and legacy writes preserve them", async (t) => {
  const db = await testDatabase(t);
  const ids = ["sol61", "sol", "m4"];
  const actor = { id: "operator", name: "operator" };
  const open = () => createModelSettings({ db, ids, worksheetModelId: "sol" });
  const settings = await open();
  assert.deepEqual(settings.candidates("chat").map(entry => entry.id), ids);
  assert.deepEqual(settings.candidates("worksheet").map(entry => entry.id), ["sol"]);
  const legacy = { order: ids, disabled: [], fallbackAfterSeconds: 30 };
  const routes = { chat: ["sol61", "m4"], worksheet: ["sol", "m4"] };
  await settings.save({ ...legacy, routes }, actor);
  await settings.save({ ...legacy, disabled: ["sol"] }, actor);
  const reopened = await open();
  assert.deepEqual(reopened.candidates("chat").map(entry => entry.id), routes.chat);
  assert.deepEqual(reopened.candidates("worksheet").map(entry => entry.id), ["m4"]);
  for (const route of [["unknown"], ["sol", "sol"], []]) {
    await assert.rejects(reopened.save({ ...legacy, routes: { worksheet: route } }, actor));
  }
  await reopened.save({ ...legacy, routes: {} }, actor);
  assert.deepEqual(reopened.candidates("worksheet").map(entry => entry.id), ["sol"]);
  assert.deepEqual(reopened.candidates("chat").map(entry => entry.id), ids);
});

test("chat uses only its candidates and honors an explicit model; other operations keep global priority", async (t) => {
  const f = await fixture(t, ["sheet", "chat", "backup"], {
    sheet: () => ({ kind: "ok" }), chat: () => ({ kind: "throw", status: 429 }), backup: () => ({ kind: "ok" }),
  });
  await f.models.admin.settings.save({
    order: ["sheet", "chat", "backup"], disabled: [], fallbackAfterSeconds: 0, routes: { chat: ["chat", "backup"] },
  }, { id: "test", name: "test" });
  assert.deepEqual(f.models.catalog().map(x => x.id), ["chat", "backup"]);
  const ask = async (model?: string) => streamText({ model: f.models.model, prompt: "x", maxRetries: 0, providerOptions: callLabel("chat", model), onError: () => {} }).text;
  assert.equal(await ask(), "backup answer");
  await assert.rejects(ask("chat"));
  const result = await generateText({ model: f.models.model, prompt: "x", providerOptions: callLabel("recognize") });
  assert.equal(result.text, "sheet answer");
  assert.deepEqual(await f.calls(), ["chat#1:error:http_429", "backup#2:ok", "chat#1:error:http_429", "sheet#1:ok"]);
});

for (const worksheetTimeoutMs of [undefined, 420_000]) {
  test(`OpenAgent worksheet models use ${worksheetTimeoutMs ?? 600_000}ms without extending chat`, async (t) => {
    const responses = new Map<string, { response: ServerResponse; conversationId: string }>();
    const cancellations: string[] = [];
    let logins = 0;
    const send = (response: ServerResponse, type: string, data: unknown) => {
      response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      if (request.url?.endsWith("/token")) {
        logins++;
        response.end(JSON.stringify({ token_type: "Basic", access_token: "timeout-token" }));
      } else if (request.url?.startsWith("/api/v1/admin/llm/")) {
        response.end(JSON.stringify({ id: "shared-model", modality: "Text" }));
      } else if (request.url?.endsWith("/cancel")) {
        cancellations.push(request.url);
        response.writeHead(204).end();
      } else if (request.url === "/api/v1/agent/chat/stream") {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const name = body.message.includes("chat-question") ? "chat" : "worksheet";
        responses.set(name, { response, conversationId: body.context.conversationId });
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        send(response, "content", { content: "RUOYU_ANSWER\npartial" });
      } else response.writeHead(404).end();
    });
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    t.after(async () => {
      const closed = once(server, "close");
      server.closeAllConnections();
      server.close();
      await closed;
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const db = await testDatabase(t);
    const log = createCallLog({ db });
    db.onClose(() => log.flush());
    const models = await createModels({
      profiles: [profile("shared", {
        model: "shared-model", baseURL: `http://127.0.0.1:${address.port}`,
        openAgent: { username: "fixture-user", agentId: "default" },
      })],
      db, log, maxOutputTokens: 4096, worksheetModelId: "shared", worksheetTimeoutMs,
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(AbortSignal, "timeout", (delay: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), delay);
      return controller.signal;
    });
    const worksheetModel = models.worksheetCandidates()[0]!.model;
    const start = async (model: typeof worksheetModel, text: string) => {
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text }] }],
      });
      const reader = stream.getReader();
      while (true) {
        const part = await reader.read();
        assert.equal(part.done, false);
        if (part.value?.type === "text-delta") return reader;
      }
    };
    const [worksheet, chat] = await Promise.all([
      start(worksheetModel, "worksheet-question"),
      start(models.model, "chat-question"),
    ]);
    try {
      t.mock.timers.tick(179_999);
      send(responses.get("chat")!.response, "content", { content: " still running" });
      assert.equal((await chat.read()).value?.type, "text-delta");
      const chatStopped = assert.rejects(chat.read(), { code: "OPENAGENT_ABORTED" });
      t.mock.timers.tick(1);
      await chatStopped;
      t.mock.timers.tick((worksheetTimeoutMs ?? 600_000) - 180_000 - 1);
      const upstream = responses.get("worksheet")!.response;
      send(upstream, "content", { content: " completed" });
      send(upstream, "done", { done: true });
      upstream.end();
      let text = "partial";
      let finish: string | undefined;
      while (true) {
        const part = await worksheet.read();
        if (part.done) break;
        if (part.value.type === "text-delta") text += part.value.delta;
        if (part.value.type === "finish") finish = part.value.finishReason.unified;
      }
      assert.equal(text, "partial completed");
      assert.equal(finish, "stop");
      assert.deepEqual(cancellations, [`/api/v1/agent/conversations/${responses.get("chat")!.conversationId}/cancel`]);
      const expiring = await start(worksheetModel, "worksheet-deadline");
      try {
        const stopped = assert.rejects(expiring.read(), { code: "OPENAGENT_ABORTED" });
        t.mock.timers.tick(worksheetTimeoutMs ?? 600_000);
        await stopped;
        assert.deepEqual(cancellations, [
          `/api/v1/agent/conversations/${responses.get("chat")!.conversationId}/cancel`,
          `/api/v1/agent/conversations/${responses.get("worksheet")!.conversationId}/cancel`,
        ]);
      } finally {
        expiring.releaseLock();
      }
      assert.equal(logins, 1);
    } finally {
      worksheet.releaseLock();
      chat.releaseLock();
    }
  });
}
