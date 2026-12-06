import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { generateText, streamText } from "ai";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { callLabel, createCallLog } from "../src/infra/llm/call-log";
import { createModels } from "../src/infra/llm/models";
import { generateConversationTitle } from "../src/modules/tutoring/conversation-title";
import { testDatabase, TEST_STORAGE_ENV } from "./support/database";

test("saved task routes select the model and effort for each actual request", async (t) => {
  const requests: unknown[][] = [];
  let failPrimary = false;
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    requests.push([
      data.model,
      data.reasoning_effort,
      data.max_tokens ?? data.max_completion_tokens,
    ]);
    if (failPrimary && data.model === "alias") {
      res.writeHead(429).end();
    } else if (data.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: '{"title":"Algebra"}' },
              finish_reason: "stop",
            },
          ],
        }),
      );
    }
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
  const profiles = loadConfig({
    ...TEST_STORAGE_ENV,
    LLM_API_KEY: "fixture",
    LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
    LLM_MODELS: JSON.stringify([
      {
        id: "a",
        model: "alias",
        supportedReasoningEfforts: ["low", "high"],
        requestOverrides: { reasoning_effort: "low" },
      },
      {
        id: "b",
        model: "MiniMax-M4",
        requestOverrides: { reasoning_effort: "max" },
      },
    ]),
  }).LLM_MODEL_PROFILES;
  const open = () =>
    createModels({
      profiles,
      db,
      log: createCallLog({ db }),
      maxOutputTokens: 123,
    });
  const models = await open();
  const app = createApp({
    model: models.model,
    llmAdmin: { log: createCallLog({ db }), models: models.admin },
  });
  const put = (extra: object) =>
    app.request("/api/v1/llm/models/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        order: ["a", "b"],
        disabled: [],
        fallbackAfterSeconds: 0,
        ...extra,
      }),
    });
  const a = { id: "a", reasoningEffort: "high" };
  const b = { id: "b", reasoningEffort: "xhigh" };
  const taskRoutes = {
    chat: [a, b],
    memory: [{ ...b, reasoningEffort: "low" }],
    title: [{ ...b, reasoningEffort: "low" }],
    recognize: [b],
    solve: [a, b],
    worksheet: [b, a],
  };
  const title = () =>
    generateConversationTitle(
      models.model,
      { captions: ["x"], images: 0 },
      "y",
      [],
      "a",
    );
  const ask = (op: "memory" | "recognize" | "solve", id?: string) =>
    generateText({
      model: models.model,
      prompt: "x",
      providerOptions: callLabel(op, id),
      maxRetries: 0,
    });
  const chat = (id?: string) =>
    streamText({
      model: models.model,
      prompt: "x",
      providerOptions: callLabel("chat", id),
      maxRetries: 0,
    }).text;
  assert.equal(await title(), "Algebra");
  assert.deepEqual(requests.pop(), ["alias", "low", 123]);
  assert.equal((await put({ taskRoutes })).status, 200);
  assert.equal((await put({ routes: { chat: ["b"] } })).status, 200);
  assert.deepEqual(
    models.catalog().map((p) => p.id),
    ["a", "b"],
  );
  assert.equal(await chat("a"), "ok");
  assert.equal(await title(), "Algebra");
  assert.deepEqual(requests.splice(0), [
    ["alias", "high", 123],
    ["MiniMax-M4", "low", 123],
  ]);

  failPrimary = true;
  assert.equal(await chat(), "ok");
  await ask("solve");
  await ask("recognize");
  await ask("memory");
  assert.deepEqual(requests.splice(0), [
    ["alias", "high", 123],
    ["MiniMax-M4", "xhigh", 123],
    ["alias", "high", 123],
    ["MiniMax-M4", "xhigh", 123],
    ["MiniMax-M4", "xhigh", 123],
    ["MiniMax-M4", "low", 123],
  ]);
  await assert.rejects(ask("recognize", "a"), { code: "MODEL_UNAVAILABLE" });
  assert.equal(requests.length, 0);
  for (const invalid of [
    [{ id: "a" }],
    [a, a],
    [{ ...a, id: "missing" }],
    [{ ...b, reasoningEffort: "none" }],
    [{ ...a, reasoningEffort: "max" }],
    [],
  ]) {
    assert.equal((await put({ taskRoutes: { memory: invalid } })).status, 400);
  }
  const reopened = await open();
  assert.deepEqual(reopened.admin.settings.get().taskRoutes, taskRoutes);
  assert.deepEqual(
    reopened
      .worksheetCandidates()
      .map(({ id, reasoningEffort }) => ({ id, reasoningEffort })),
    [b, a],
  );
  assert.deepEqual(
    (await reopened.admin.settings.audit())[0]?.after.taskRoutes,
    taskRoutes,
  );
  assert.equal((await put({ taskRoutes: {} })).status, 200);
  assert.deepEqual(
    models.catalog().map((p) => p.id),
    ["b"],
  );
});
