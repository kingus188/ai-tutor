import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { createCallLog } from "../src/infra/llm/call-log";
import { createModels } from "../src/infra/llm/models";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { testDatabase, TEST_STORAGE_ENV } from "./support/database";

const HEADERS = { "content-type": "application/json", accept: "text/event-stream" };
const question = [{ role: "user", content: "1+1" }];

interface Call {
  model: string;
  effort?: string;
  messages: { role: string; content: unknown }[];
}

/** The real router and adapters in front of a local provider that speaks both protocols. */
async function fixture(t: TestContext, profiles: object[], options: { fail?: string[]; silentMs?: number } = {}) {
  const calls: Call[] = [];
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    calls.push({ model: data.model, effort: data.reasoning?.effort ?? data.reasoning_effort, messages: data.input ?? data.messages });
    if (options.fail?.includes(data.model)) return res.writeHead(500).end();
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (options.silentMs) {
      res.flushHeaders();
      await delay(options.silentMs);
    }
    const answer = { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "2", annotations: [] }] };
    const events = data.input
      ? [
          { type: "response.created", response: { id: "r1", created_at: 0, model: data.model } },
          { type: "response.output_item.added", output_index: 0, item: { ...answer, content: [] } },
          { type: "response.output_text.delta", output_index: 0, item_id: "m1", delta: "2" },
          { type: "response.output_item.done", output_index: 0, item: answer },
          { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 }, output: [answer] } },
        ]
      : [{ choices: [{ index: 0, delta: { content: "2" }, finish_reason: "stop" }] }];
    res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => {
    upstream.closeAllConnections();
    return new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const db = await testDatabase(t);
  const config = loadConfig({
    ...TEST_STORAGE_ENV,
    LLM_API_KEY: "fixture",
    LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
    LLM_MODELS: JSON.stringify(profiles),
  });
  const models = await createModels({ profiles: config.LLM_MODEL_PROFILES, db, log: createCallLog({ db }), maxOutputTokens: 123 });
  const app = createApp({
    model: models.model,
    modelCatalog: models.catalog,
    reasoningEfforts: models.reasoningEfforts,
    conversations: new ConversationRepository(db),
  });
  return {
    calls,
    ask: (body: object, headers: object = {}) =>
      app.request("/api/v1/tutoring/chat", { method: "POST", headers: { ...HEADERS, ...headers }, body: JSON.stringify({ messages: question, ...body }) }),
    advertised: async () => (await (await app.request("/api/v1/models")).json()).reasoningEfforts,
    save: (settings: object) =>
      models.admin.settings.save({ order: profiles.map((p) => (p as { id: string }).id), disabled: [], fallbackAfterSeconds: 0, ...settings }, { id: "operator", name: "operator" }),
  };
}

const gpt = { id: "gpt", model: "gpt-6.2-sol" };
const minimax = { id: "minimax", model: "MiniMax-M4" };

const low = { reasoningEffort: { level: "low" } };
const high = { reasoningEffort: { level: "high", required: true } };

test("stateless chat prefers low over the route unless the caller specifies an effort", async (t) => {
  const f = await fixture(t, [gpt, minimax]);
  await f.save({ taskRoutes: { chat: [{ id: "gpt", reasoningEffort: "max" }, { id: "minimax", reasoningEffort: "medium" }] } });
  const advertised = await f.advertised();
  for (const level of ["low", "medium", "high"]) assert.ok(advertised.includes(level));
  for (const model of ["gpt", "minimax"])
    for (const [body, effort] of [[low, "low"], [high, "high"], [{}, "low"], [{ reasoningEffort: { level: "medium" } }, "medium"]] as const) {
      const response = await f.ask({ ...body, model });
      assert.equal(response.status, 200);
      assert.match(await response.text(), /event: done/);
      assert.equal(f.calls.at(-1)!.effort, effort);
    }
});

test("omitted effort prefers low on fallback and preserves a route without low support", async (t) => {
  const f = await fixture(t, [gpt, minimax, { id: "alias", model: "alias", supportedReasoningEfforts: ["high"] }], { fail: ["gpt-6.2-sol"] });
  assert.match(await (await f.ask({})).text(), /event: done/);
  assert.deepEqual([...new Set(f.calls.map((c) => `${c.model}:${c.effort}`))], ["gpt-6.2-sol:low", "MiniMax-M4:low"]);

  await f.save({ taskRoutes: { chat: [{ id: "alias", reasoningEffort: "high" }] } });
  assert.match(await (await f.ask({})).text(), /event: done/);
  assert.equal(f.calls.at(-1)!.model, "alias");
  assert.equal(f.calls.at(-1)!.effort, "high");
});

test("a required effort skips models that lack it, while a preferred one keeps them", async (t) => {
  const f = await fixture(t, [{ id: "alias", model: "alias" }, { id: "small", model: "small", supportedReasoningEfforts: ["low"] }, minimax]);
  assert.match(await (await f.ask(high)).text(), /event: done/);
  assert.deepEqual(f.calls.map((c) => [c.model, c.effort]), [["MiniMax-M4", "high"]]);
  assert.match(await (await f.ask(low)).text(), /event: done/);
  assert.deepEqual([f.calls.at(-1)!.model, f.calls.at(-1)!.effort], ["alias", undefined]);

  const before = f.calls.length;
  for (const model of ["alias", "small"]) {
    const response = await f.ask({ ...high, model });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "MODEL_UNAVAILABLE");
  }
  assert.equal((await f.ask({ ...high, model: "unknown" })).status, 400);
  await f.save({ disabled: ["minimax"] });
  assert.deepEqual(await f.advertised(), ["low"]);
  assert.equal((await f.ask(high)).status, 503);
  assert.equal(f.calls.length, before, "an unavailable effort never reaches a provider");
});

test("a failed answer falls back only to another model with the required effort", async (t) => {
  const f = await fixture(t, [gpt, { id: "small", model: "small", supportedReasoningEfforts: ["low"] }, minimax], { fail: ["gpt-6.2-sol"] });
  assert.match(await (await f.ask(high)).text(), /event: done/);
  assert.deepEqual([...new Set(f.calls.map((c) => `${c.model}:${c.effort}`))], ["gpt-6.2-sol:high", "MiniMax-M4:high"]);
});

test("silent thinking at a required effort is not abandoned for the next model", async (t) => {
  const f = await fixture(t, [gpt, minimax], { silentMs: 1500 });
  await f.save({ fallbackAfterSeconds: 1 });
  assert.match(await (await f.ask(high)).text(), /event: done/);
  assert.deepEqual(f.calls.map((c) => c.model), ["gpt-6.2-sol"]);
  assert.match(await (await f.ask(low)).text(), /event: done/);
  assert.deepEqual(f.calls.slice(1).map((c) => c.model), ["gpt-6.2-sol", "MiniMax-M4"]);
});

test("consecutive answers in the caller's history reach the model as one turn", async (t) => {
  const f = await fixture(t, [gpt, minimax]);
  for (const model of ["gpt", "minimax"]) {
    await (await f.ask({ messages: [{ role: "user", content: "x+1=3" }, { role: "assistant", content: "x = 3" }, { role: "assistant", content: "应为 x = 2" }, { role: "user", content: "why" }], model })).text();
    const sent = f.calls.at(-1)!.messages.slice(1);
    assert.deepEqual(sent.map((m) => m.role), ["user", "assistant", "user"]);
    assert.match(JSON.stringify(sent[1].content), /x = 3.*x = 2/);
  }
});

test("invalid efforts and saved conversations are rejected", async (t) => {
  const f = await fixture(t, [gpt]);
  for (const reasoningEffort of ["high", null, {}, { level: "extreme" }, { level: "high", required: "yes" }, { level: "high", mode: "deep" }])
    assert.equal((await f.ask({ reasoningEffort })).status, 400, JSON.stringify(reasoningEffort));
  const owner = { "X-Agent-Owner": "owner-1" };
  assert.equal((await f.ask(high, owner)).status, 400);
  assert.equal(f.calls.length, 0);
  // Conversations saved here keep the configured effort.
  await f.save({ taskRoutes: { chat: [{ id: "gpt", reasoningEffort: "medium" }] } });
  await (await f.ask({}, owner)).text();
  assert.equal(f.calls[0].effort, "medium");
});
