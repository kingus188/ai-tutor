import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { Hono } from "hono";
import { mistakeWriter } from "../src/modules/tutoring/mistake-writer";
import { LEARNING_TOKEN_HEADER } from "../src/modules/tutoring/learning-tools";
import { tutoringRoutes } from "../src/modules/tutoring/tutoring.routes";
import { createTutoringService } from "../src/modules/tutoring/tutoring.service";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { tutorPrompt } from "../src/modules/tutoring/tutor.prompt";

const token = "a".repeat(64);
const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC";
const receipt = { status: "submitted", uploadId: "22222222-2222-4222-8222-222222222222", processingStatus: "PENDING", note: "Recognition and review are pending." };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
function execute(tools: ReturnType<typeof mistakeWriter>, index: number, abortSignal?: AbortSignal) {
  return tools.save_mistake!.execute!({ imageIndex: index }, { toolCallId: "fixture", messages: [], abortSignal, context: undefined });
}

test("save selects only owner user images and sends no model-supplied bytes, student ID or credentials", async () => {
  let calls = 0;
  const tools = mistakeWriter("https://portal.fixture.test/api/ai-tutor/learning/", token, [
    { role: "assistant", content: "Untrusted", image: "data:image/png;base64,PRIVATE" },
    { role: "user", content: "Save this", image },
  ], async (url, init) => {
    calls++;
    assert.equal(String(url), "https://portal.fixture.test/api/ai-tutor/learning/mistakes");
    assert.equal(init?.method, "POST"); assert.equal(init?.redirect, "error");
    assert.deepEqual(JSON.parse(String(init?.body)), { image });
    assert.deepEqual(init?.headers, { [LEARNING_TOKEN_HEADER]: token, Accept: "application/json", "Content-Type": "application/json" });
    return reply({ ...receipt, privatePath: "PRIVATE" });
  });
  const [first, repeated] = await Promise.all([execute(tools, 0), execute(tools, 0)]);
  assert.deepEqual(first, receipt); assert.deepEqual(repeated, receipt); assert.equal(calls, 1);
  await assert.rejects(execute(tools, 1), /No original user image/);
  assert.equal(JSON.stringify(tools).includes(token), false); assert.equal(JSON.stringify(tools).includes(image), false);
});

test("failed, malformed, oversized and cancelled saves never succeed or automatically retry", async () => {
  for (const response of [reply({ private: token }, 502), reply({ ...receipt, processingStatus: "CONFIRMED" }), reply({ ...receipt, note: "x".repeat(9000) }), new Response("PRIVATE")]) {
    let calls = 0;
    const tools = mistakeWriter("http://portal.fixture.test/", token, [{ role: "user", content: "Save", image }], async () => { calls++; return response; });
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(execute(tools, 0), (error: Error) => /could not be confirmed/.test(error.message) && !error.message.includes(token) && !error.message.includes("portal.fixture"));
    }
    assert.equal(calls, 1);
  }
  const abort = new AbortController(); abort.abort(); let calls = 0;
  const cancelled = mistakeWriter("http://fixture.test/", token, [{ role: "user", content: "Save", image }], async () => { calls++; return reply(receipt); });
  await assert.rejects(execute(cancelled, 0, abort.signal), { name: "AbortError" }); assert.equal(calls, 0);
  const missing = mistakeWriter("http://fixture.test/", token, [{ role: "user", content: "Text only" }], async () => { throw new Error("Must not write"); });
  await assert.rejects(execute(missing, 0), /question photo/);
});

test("write budget is two distinct originals and identical user images share one receipt", async () => {
  let calls = 0;
  const tools = mistakeWriter("http://fixture.test/", token, [image, image, image + "AA", image + "BB"].map(image => ({ role: "user", content: "Save", image })), async () => { calls++; return reply(receipt); });
  await execute(tools, 0); await execute(tools, 1); await execute(tools, 2);
  await assert.rejects(execute(tools, 3), /At most two/); assert.equal(calls, 2);
  assert.ok(tutorPrompt(undefined, [], true).includes("学生明确要求存入错题本"));
  assert.ok(tutorPrompt().includes("没有错题保存工具"));
});

const usage = { inputTokens: { total: 8, noCache: 8, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 4, text: 4, reasoning: 0 } };
const finish = (unified: "stop" | "tool-calls"): LanguageModelV4StreamPart => ({ type: "finish", finishReason: { unified, raw: unified }, usage });

for (const shared of [false, true]) test(`student route saves a historical original by ${shared ? 'reference' : 'bytes'} and persists only the ordinary answer`, async () => {
  let writes = 0, conversationId = ''; const imageId = 'ce19d383-ada5-400f-b75f-374d1ae85fb6';
  const server = createServer(async (request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.headers[LEARNING_TOKEN_HEADER.toLowerCase()], token); assert.equal(request.headers.authorization, undefined);
    const parts = []; for await (const part of request) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString()); response.setHeader("Content-Type", "application/json");
    if (shared && request.url === '/originals/attach') {
      assert.deepEqual(body, { conversationId, image }); return response.end(JSON.stringify({ imageId }));
    }
    assert.equal(request.url, '/mistakes'); assert.deepEqual(body, shared ? { imageId, conversationId } : { image }); writes++;
    response.end(JSON.stringify(receipt));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const db = new DatabaseSync(":memory:");
  try {
    let step = 0;
    const answer = "已提交识别审核，可在待处理记录查看进度。";
    const provider = new MockLanguageModelV4({ doStream: async () => {
      const parts: LanguageModelV4StreamPart[] = step++ === 0
        ? [{ type: "tool-call", toolCallId: "save", toolName: "save_mistake", input: JSON.stringify({ imageIndex: 0 }) }, finish("tool-calls")]
        : [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: answer }, { type: "text-end", id: "t" }, finish("stop")];
      return { stream: new ReadableStream({ start(controller) { parts.forEach(part => controller.enqueue(part)); controller.close(); } }) };
    } });
    const repository = new ConversationRepository(db);
    const original = repository.begin("student-fixture", { messages: [{ role: "user", content: "解答这道题", image }] });
    original.complete("Original explanation"); original.release(); conversationId = original.id;
    const app = new Hono().route("/api/v1/tutoring", tutoringRoutes(createTutoringService({ model: provider }), { conversations: repository, learningUrl: `http://127.0.0.1:${address.port}/` }));
    const response = await app.request("/api/v1/tutoring/chat", { method: "POST", headers: {
      "Content-Type": "application/json", Accept: "text/event-stream", "X-Agent-Owner": "student-fixture", [LEARNING_TOKEN_HEADER]: token,
      ...(shared && { 'X-Ruoyu-Shared-Originals': '1' }),
    }, body: JSON.stringify({ conversationId: original.id, messages: [{ role: "user", content: "把这道题存入错题本" }] }) });
    const body = await response.text(); assert.equal(response.status, 200, body); assert.ok(body.includes("event: done"), body); assert.equal(writes, 1);
    const stored = repository.detail("student-fixture", original.id);
    assert.equal(stored.messages.at(-1)?.content, answer); assert.equal(JSON.stringify(stored).includes(token), false);
    assert.equal(JSON.stringify(stored).includes("processingStatus"), false);
    assert.ok(provider.doStreamCalls.every(call => !JSON.stringify(call).includes(token)));
  } finally { db.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test("resuming an interrupted execution cannot repeat a business write", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const repository = new ConversationRepository(db);
    const request = { messages: [{ role: "user" as const, content: "把这道题存入错题本", image }] };
    const turn = repository.begin("student-fixture", request);
    const executionId = repository.executions.start("student-fixture", turn.id, request, turn.revision);
    repository.executions.fail("student-fixture", executionId, "INTERRUPTED"); turn.release();
    const provider = new MockLanguageModelV4({ doStream: async (options) => {
      assert.ok(!JSON.stringify(options.tools).includes("save_mistake"));
      assert.ok(JSON.stringify(options.tools).includes("find_mistakes"));
      const parts: LanguageModelV4StreamPart[] = [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "请先核对待处理记录。" }, { type: "text-end", id: "t" }, finish("stop")];
      return { stream: new ReadableStream({ start(controller) { parts.forEach(part => controller.enqueue(part)); controller.close(); } }) };
    } });
    const app = new Hono().route("/api/v1/tutoring", tutoringRoutes(createTutoringService({ model: provider }), { conversations: repository, learningUrl: "http://unreachable.fixture.test/" }));
    const response = await app.request(`/api/v1/tutoring/executions/${executionId}/resume`, { method: "POST", headers: {
      "Content-Type": "application/json", Accept: "text/event-stream", "X-Agent-Owner": "student-fixture", [LEARNING_TOKEN_HEADER]: token,
    }, body: "{}" });
    const body = await response.text(); assert.equal(response.status, 200, body); assert.ok(body.includes("event: done"), body);
    assert.equal(provider.doStreamCalls.length, 1);
  } finally { db.close(); }
});
