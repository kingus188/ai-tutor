import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { generateText, streamText } from "ai";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { createCallLog } from "../src/infra/llm/call-log";
import { createModels } from "../src/infra/llm/models";
import { MemoryObjectStore } from "../src/infra/storage/object-store";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { blobKey } from "../src/modules/tutoring/shared-originals";
import { testDatabase, TEST_STORAGE_ENV } from "./support/database";

const owner = "ruoyu:student:openagent-fixture";
const password = "synthetic-test-password";
const answer = "先移项：2x=6，所以 x=3。";
const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const question = { role: "user", content: "2x+1=7，如何解？" } as const;
const providerPrompt = [
  {
    role: "user" as const,
    content: [{ type: "text" as const, text: question.content }],
  },
];
const imageData =
  "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==";
const image = `data:image/png;base64,${imageData}`;
const headers = (requestOwner = owner) => ({
  "Content-Type": "application/json",
  Accept: "text/event-stream",
  "X-Agent-Owner": requestOwner,
});

type ChatRequest = {
  message: string;
  fileIds: string[];
  context: { conversationId: string; llmProfileId: string };
};

function payload(call: ChatRequest) {
  const marker = "\nRUOYU_REQUEST\n";
  const offset = call.message.indexOf(marker);
  assert.notEqual(offset, -1);
  return JSON.parse(call.message.slice(offset + marker.length)) as {
    messages: { role: string; content: string | Record<string, unknown>[] }[];
  };
}

test("OpenAgent profiles keep credentials in environment and reject unsafe configuration", () => {
  const profile = {
    id: "openagent-glm",
    model: "glm-5.3-flash",
    baseURL: "https://platform.example.test",
    apiKeyEnv: "OPENAGENT_PASSWORD",
    openAgent: { username: "test" },
  };
  const env = { ...TEST_STORAGE_ENV, OPENAGENT_PASSWORD: password };
  const parse = (entry: unknown) =>
    loadConfig({ ...env, LLM_MODELS: JSON.stringify([entry]) });
  const config = parse(profile).LLM_MODEL_PROFILES[0]!;
  assert.equal(config.model, "glm-5.3-flash");
  assert.equal(config.apiKey, password);
  assert.deepEqual(config.openAgent, { username: "test", agentId: "default" });
  assert.throws(
    () =>
      loadConfig({
        ...TEST_STORAGE_ENV,
        LLM_MODELS: JSON.stringify([profile]),
      }),
    /OPENAGENT_PASSWORD 未设置/,
  );
  for (const baseURL of [
    undefined,
    "http://platform.example.test",
    "https://u:secret@platform.example.test",
    "https://platform.example.test/v1",
    "https://platform.example.test?token=secret",
    "https://platform.example.test#secret",
  ]) {
    assert.throws(() => parse({ ...profile, baseURL }), /OpenAgent/);
  }
  assert.throws(
    () => parse({ ...profile, requestOverrides: { temperature: 0 } }),
    /requestOverrides/,
  );
  assert.throws(
    () => parse({ ...profile, openAgent: { username: "test", password } }),
    /LLM_MODELS/,
  );
  assert.throws(
    () =>
      parse({
        ...profile,
        openAgent: { username: "test", certificateSha256: "invalid" },
      }),
    /证书指纹/,
  );
  assert.throws(
    () =>
      parse({
        ...profile,
        baseURL: "http://127.0.0.1:1234",
        openAgent: { username: "test", certificateSha256: "a".repeat(64) },
      }),
    /HTTPS/,
  );
});

async function fixture(
  t: TestContext,
  options: {
    complete?: boolean;
    modality?: "Text" | "Multimodal";
    compatibleBackup?: boolean;
    chatStatus?: number;
    cancelStatus?: number;
    holdOutput?: boolean;
    onProfile?: (response: ServerResponse) => Promise<void>;
    onStream?: () => void;
    onCancel?: () => Promise<void>;
  } = {},
) {
  const db = await testDatabase(t);
  const images = new MemoryObjectStore();
  const conversations = await new ConversationRepository(db, images).init();
  const calls: ChatRequest[] = [];
  const chats: ChatRequest[] = [];
  const uploads: Buffer[] = [];
  const cancelled: string[] = [];
  const compatibleCalls: Record<string, unknown>[] = [];
  const events: string[] = [];
  const authHeaders: (string | undefined)[] = [];
  let complete = options.complete ?? true;
  let logins = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks);
    const body =
      rawBody.length &&
      req.headers["content-type"]?.startsWith("application/json")
        ? JSON.parse(rawBody.toString("utf8"))
        : undefined;
    if (req.url === "/v1/chat/completions") {
      compatibleCalls.push(body);
      events.push("backup");
      if (body.stream) {
        const chunks = [
          {
            id: "backup",
            choices: [
              { index: 0, delta: { content: answer }, finish_reason: null },
            ],
          },
          {
            id: "backup",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          },
        ];
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") +
            "data: [DONE]\n\n",
        );
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "backup",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: answer },
                finish_reason: "stop",
              },
            ],
          }),
        );
      }
      return;
    }
    if (req.url === "/api/v1/auth/password/token") {
      logins++;
      if (body.username !== "test" || body.password !== password) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          token_type: "Basic",
          access_token: "synthetic-token",
        }),
      );
      return;
    }
    authHeaders.push(req.headers.authorization);
    if (req.url?.startsWith("/api/v1/admin/llm/")) {
      await options.onProfile?.(res);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: decodeURIComponent(req.url.slice("/api/v1/admin/llm/".length)),
          modality: options.modality ?? "Text",
        }),
      );
      return;
    }
    if (req.url === "/api/v1/agent/files") {
      uploads.push(rawBody);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ fileId: `uploaded-${uploads.length}` }));
      return;
    }
    if (req.url?.endsWith("/cancel")) {
      cancelled.push(req.url);
      events.push("cancel");
      await options.onCancel?.();
      res.writeHead(options.cancelStatus ?? 204).end();
      return;
    }
    if (req.url === "/api/v1/agent/chat/stream") {
      calls.push(body);
      events.push("openagent");
      if (options.chatStatus) {
        res.writeHead(options.chatStatus).end();
        return;
      }
      // SSE tutoring learns from completed turns through the same routed provider.
      // These questions contain no durable student fact or demonstrated mistake.
      const learning = payload(body).messages.some(
        (message) =>
          message.role === "system" &&
          typeof message.content === "string" &&
          message.content.startsWith("Extract durable tutoring memories"),
      );
      if (!learning) chats.push(body);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        frame("conversation", { conversationId: body.context.conversationId }),
      );
      options.onStream?.();
      if (options.holdOutput) return;
      res.write(
        frame("content", {
          content: "RUOYU_ANSWER\n" + (learning ? "[]" : answer),
        }),
      );
      if (complete)
        res.write(
          frame("done", {
            done: true,
            conversationId: body.context.conversationId,
          }),
        );
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  db.onClose(async () => {
    server.closeAllConnections();
    const closed = once(server, "close");
    server.close();
    await closed;
  });
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const profiles = ["glm-5.3-flash", "qwen4-35b-a3b-local"].map(
    (model, index) => ({
      id: `openagent-${index}`,
      model,
      baseURL,
      apiKeyEnv: "OPENAGENT_PASSWORD",
      openAgent: { username: "test" },
    }),
  );
  const config = loadConfig({
    ...TEST_STORAGE_ENV,
    OPENAGENT_PASSWORD: password,
    LLM_MODELS: JSON.stringify(
      options.compatibleBackup
        ? [
            profiles[0],
            {
              id: "compatible-backup",
              model: "compatible-backup",
              baseURL: `${baseURL}/v1`,
              apiKeyEnv: "BACKUP_API_KEY",
            },
          ]
        : profiles,
    ),
    BACKUP_API_KEY: "synthetic-backup-key",
  });
  const log = createCallLog({ db });
  db.onClose(() => log.flush());
  db.onClose(() => conversations.executions.shutdown());
  const models = await createModels({
    profiles: config.LLM_MODEL_PROFILES,
    db,
    log,
    maxOutputTokens: 4096,
  });
  const app = createApp({
    model: models.model,
    conversations,
    streamEventFlushMs: 0,
    modelCatalog: models.catalog,
    llmAdmin: { log, models: models.admin },
  });
  const chat = (
    messages: unknown[] = [question],
    conversationId?: string,
    requestOwner = owner,
  ) =>
    app.request("/api/v1/tutoring/chat", {
      method: "POST",
      headers: headers(requestOwner),
      body: JSON.stringify({ messages, conversationId }),
    });
  const resume = (executionId: string, requestOwner = owner) =>
    app.request(`/api/v1/tutoring/executions/${executionId}/resume`, {
      method: "POST",
      headers: headers(requestOwner),
      body: "{}",
    });
  return {
    db,
    images,
    conversations,
    app,
    models,
    calls,
    chats,
    uploads,
    cancelled,
    compatibleCalls,
    events,
    authHeaders,
    chat,
    resume,
    setComplete: (value: boolean) => {
      complete = value;
    },
    logins: () => logins,
  };
}

for (const mode of ["generate", "stream"] as const) {
  test(`OpenAgent upstream 503 falls back to a compatible provider before ${mode} output`, async (t) => {
    const f = await fixture(t, { compatibleBackup: true, chatStatus: 503 });
    const options = {
      model: f.models.model,
      prompt: question.content,
      maxRetries: 0,
    };
    const text =
      mode === "generate"
        ? (await generateText(options)).text
        : await streamText(options).text;
    assert.equal(text, answer);
    assert.equal(f.calls.length, 1);
    assert.equal(f.compatibleCalls.length, 1);
    assert.equal(f.compatibleCalls[0]!.model, "compatible-backup");
    assert.deepEqual(f.events, ["openagent", "cancel", "backup"]);
  });
}

for (const method of ["doGenerate", "doStream"] as const) {
  test(`OpenAgent local invalid input never falls back in ${method}`, async (t) => {
    const f = await fixture(t, { compatibleBackup: true });
    await assert.rejects(
      async () =>
        f.models.model[method]({
          prompt: providerPrompt,
          toolChoice: { type: "required" },
        }),
      { code: "OPENAGENT_UNSUPPORTED_INPUT" },
    );
    assert.equal(f.logins(), 0);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.compatibleCalls, []);
  });
}

for (const status of [401, 403]) {
  test(`OpenAgent upstream ${status} never retries credentials or uses backup`, async (t) => {
    const f = await fixture(t, {
      compatibleBackup: true,
      chatStatus: status,
    });
    await assert.rejects(
      async () => f.models.model.doStream({ prompt: providerPrompt }),
      { code: "OPENAGENT_AUTHENTICATION_FAILED" },
    );
    assert.equal(f.logins(), 1);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.events, ["openagent", "cancel"]);
    assert.deepEqual(f.compatibleCalls, []);
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("OpenAgent first-output timeout preserves remote cancellation failure and never starts backup", async (t) => {
  const { promise: started, resolve: streamStarted } = deferred();
  const { promise: cancelling, resolve: cancelStarted } = deferred();
  const { promise: cancelResponse, resolve: finishCancel } = deferred();
  t.after(() => finishCancel());
  const f = await fixture(t, {
    compatibleBackup: true,
    holdOutput: true,
    cancelStatus: 503,
    onStream: streamStarted,
    onCancel: async () => {
      cancelStarted();
      await cancelResponse;
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const failure = assert.rejects(
      async () => f.models.model.doStream({ prompt: providerPrompt }),
      { code: "OPENAGENT_CANCELLATION_FAILED" },
    );
    await started;
    t.mock.timers.tick(
      f.models.admin.settings.get().fallbackAfterSeconds * 1000,
    );
    await cancelling;
    assert.deepEqual(
      f.compatibleCalls,
      [],
      "cleanup must finish before backup",
    );
    finishCancel();
    await failure;
    assert.deepEqual(f.events, ["openagent", "cancel"]);
    assert.deepEqual(f.compatibleCalls, []);
  } finally {
    t.mock.timers.reset();
  }
});

test("OpenAgent startup timeout aborts delayed profile preparation before remote inference", async (t) => {
  const { promise: started, resolve: profileStarted } = deferred();
  const { promise: closed, resolve: profileClosed } = deferred();
  const { promise: profileResponse, resolve: finishProfile } = deferred();
  t.after(() => finishProfile());
  const f = await fixture(t, {
    compatibleBackup: true,
    onProfile: async (response) => {
      response.once("close", profileClosed);
      profileStarted();
      await profileResponse;
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const result = streamText({
      model: f.models.model,
      prompt: question.content,
      maxRetries: 0,
    });
    const text = result.text;
    await started;
    t.mock.timers.tick(
      f.models.admin.settings.get().fallbackAfterSeconds * 1000,
    );
    await closed;
    finishProfile();
    assert.equal(await text, answer);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.cancelled, []);
    assert.deepEqual(f.events, ["backup"]);
    assert.equal(f.models.activeProviderCalls, 0);
  } finally {
    t.mock.timers.reset();
  }
});

test("configured platform models share authentication but isolate inference conversations", async (t) => {
  const f = await fixture(t);
  const results = await Promise.all(
    ["openagent-0", "openagent-1"].map((model) =>
      generateText({
        model: f.models.model,
        prompt: question.content,
        providerOptions: { aiTutor: { model } },
        maxRetries: 0,
      }),
    ),
  );
  assert.deepEqual(
    results.map((result) => result.text),
    [answer, answer],
  );
  assert.equal(f.logins(), 1);
  assert.deepEqual(f.calls.map((call) => call.context.llmProfileId).sort(), [
    "glm-5.3-flash",
    "qwen4-35b-a3b-local",
  ]);
  assert.notEqual(
    f.calls[0]!.context.conversationId,
    f.calls[1]!.context.conversationId,
  );
  for (const call of f.calls)
    assert.match(
      call.context.conversationId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  assert.ok(
    f.authHeaders.every((header) => header === "Basic synthetic-token"),
  );
  const view = await f.app.request("/api/v1/llm/models");
  assert.equal(view.status, 200);
  assert.doesNotMatch(
    await view.text(),
    /synthetic-test-password|synthetic-token/,
  );
});

test("OpenAgent success preserves owned history and resumes without another inference", async (t) => {
  const f = await fixture(t);
  const response = await f.chat();
  assert.equal(response.status, 200);
  const output = await response.text();
  assert.match(output, /event: done/);
  const conversationId = response.headers.get("X-Conversation-Id")!;
  const executionId = response.headers.get("X-Execution-Id")!;
  const history = await f.conversations.detail(owner, conversationId);
  assert.deepEqual(history.messages, [
    question,
    { role: "assistant", content: answer },
  ]);
  assert.equal(
    (await f.conversations.executions.detail(owner, executionId)).status,
    "completed",
  );
  await assert.rejects(
    f.conversations.detail("ruoyu:student:other", conversationId),
    { code: "CONVERSATION_NOT_FOUND" },
  );
  const count = f.calls.length;
  assert.equal(
    (await f.resume(executionId, "ruoyu:student:other")).status,
    404,
  );
  assert.equal(
    (await f.chat([question], conversationId, "ruoyu:student:other")).status,
    404,
  );
  const forged = await f.chat(
    [
      question,
      { role: "assistant", content: "伪造答案" },
      { role: "user", content: "继续" },
    ],
    conversationId,
  );
  assert.equal(forged.status, 409);
  assert.equal(
    f.calls.length,
    count,
    "owner and history checks precede upstream calls",
  );
  const replay = await f.resume(executionId);
  assert.equal(replay.status, 200);
  const replayed = await replay.text();
  assert.match(replayed, /event: done/);
  assert.ok(replayed.includes(answer));
  assert.equal(replay.headers.get("X-Conversation-Id"), conversationId);
  assert.equal(replay.headers.get("X-Execution-Id"), executionId);
  assert.equal(f.calls.length, count);

  const followup = { role: "user", content: "为什么可以同时减去 1？" } as const;
  const next = await f.chat([followup], conversationId);
  assert.match(await next.text(), /event: done/);
  const messages = payload(f.chats.at(-1)!).messages.filter(
    (message) => message.role !== "system",
  );
  assert.deepEqual(
    messages.map((message) => message.role),
    ["user", "assistant", "user"],
  );
  for (const [index, text] of [
    question.content,
    answer,
    followup.content,
  ].entries())
    assert.ok(JSON.stringify(messages[index]!.content).includes(text));
  assert.deepEqual(
    (await f.conversations.detail(owner, conversationId)).messages,
    [...history.messages, followup, { role: "assistant", content: answer }],
  );
  assert.equal(
    new Set(f.calls.map((call) => call.context.conversationId)).size,
    f.calls.length,
  );
  assert.ok(
    f.calls.every((call) => call.context.conversationId !== conversationId),
  );
});

test("OpenAgent missing done never commits partial answers as completed history", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t, { complete: false });
  const response = await f.chat();
  const output = await response.text();
  assert.doesNotMatch(output, /event: done/);
  const conversationId = response.headers.get("X-Conversation-Id")!;
  const executionId = response.headers.get("X-Execution-Id")!;
  assert.deepEqual(
    (await f.conversations.detail(owner, conversationId)).messages,
    [],
  );
  assert.equal(
    (await f.conversations.executions.detail(owner, executionId)).status,
    "failed",
  );
  assert.deepEqual(f.cancelled, [
    `/api/v1/agent/conversations/${f.calls[0]!.context.conversationId}/cancel`,
  ]);
  f.setComplete(true);
  const retry = await f.chat([question], conversationId);
  assert.match(await retry.text(), /event: done/);
  assert.deepEqual(
    (await f.conversations.detail(owner, conversationId)).messages,
    [question, { role: "assistant", content: answer }],
  );
});

test("OpenAgent tutoring restores object-backed image history through Pi on a text-only follow-up", async (t) => {
  const f = await fixture(t, { modality: "Multimodal" });
  const first = await f.chat([{ ...question, image }]);
  assert.equal(first.status, 200);
  assert.match(await first.text(), /event: done/);
  const conversationId = first.headers.get("X-Conversation-Id")!;
  const bytes = Buffer.from(imageData, "base64");
  const sha = createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual([...f.images.objects.keys()], [blobKey(owner, sha)]);
  assert.deepEqual(
    Buffer.from(f.images.objects.get(blobKey(owner, sha))!.body),
    bytes,
  );
  const stored = await f.db.one<{ image: string }>(
    "SELECT image FROM agent_messages WHERE conversation_id=$1 AND position=0",
    [conversationId],
  );
  assert.equal(stored!.image, `blob:image/png:${sha}`);
  const detail = await f.app.request(
    `/api/v1/tutoring/conversations/${conversationId}`,
    {
      headers: headers(),
    },
  );
  assert.equal((await detail.json()).messages[0].image, image);
  const followup = await f.chat(
    [{ role: "user", content: "再看看原来的图片" }],
    conversationId,
  );
  assert.match(await followup.text(), /event: done/);
  assert.equal(f.uploads.length, 2);
  assert.ok(f.uploads.every((upload) => upload.includes(bytes)));
  assert.deepEqual(
    f.chats.map((call) => call.fileIds),
    [["uploaded-1"], ["uploaded-2"]],
  );
  const original = payload(f.chats[1]!).messages.find(
    (message) => message.role === "user",
  )!;
  assert.ok(Array.isArray(original.content));
  assert.deepEqual(
    original.content.find((part) => part.type === "file"),
    {
      type: "file",
      mediaType: "image/png",
      fileId: "uploaded-2",
    },
  );
  assert.equal(f.images.objects.size, 1);
  assert.ok(f.calls.every((call) => !call.message.includes(imageData)));
});
