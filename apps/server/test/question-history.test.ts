import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import type { QuestionAsset, QuestionMeta } from "@ai-tutor/shared/question-meta";
import { createServer } from "node:http";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { createApp } from "../src/app";
import { LEARNING_TOKEN_HEADER } from "../src/modules/tutoring/learning-tools";

const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC";
const meta = (id: string, assetId?: string): QuestionMeta => ({ version: 1, status: "prepared", problems: [{ id, subject: 2, statement: "x + 1 = 3", sourcePositions: [0], assetIds: assetId ? [assetId] : [], outcome: "unknown", knowledgePoints: [] }] });

test("history retains metadata and separate owned images across repository reopen without changing legacy messages", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const repository = new ConversationRepository(db);
    const turn = repository.begin("student", { messages: [{ role: "user", content: "Explain", image }] });
    const asset: QuestionAsset = { id: randomUUID(), sourcePosition: 0, box: { x1: 0, y1: 0, x2: 1000, y2: 1000 }, width: 1, height: 1, image };
    const annotation = meta(randomUUID(), asset.id);
    turn.complete("x = 2", undefined, { meta: annotation, assets: [asset] }); turn.release();
    const reopened = new ConversationRepository(db);
    const detail = reopened.detail("student", turn.id);
    assert.deepEqual(detail.messages[0].meta, annotation); assert.equal(detail.messages[0].position, 0);
    assert.equal(detail.messages[1].meta, undefined);
    assert.deepEqual(reopened.questions.asset("student", turn.id, asset.id), asset);
    assert.throws(() => reopened.questions.asset("other", turn.id, asset.id), /不存在/);
    const legacy = reopened.begin("student", { messages: [{ role: "user", content: "Old-style question" }] });
    legacy.complete("Answer"); legacy.release();
    assert.deepEqual(reopened.detail("student", legacy.id).messages, [{ role: "user", content: "Old-style question" }, { role: "assistant", content: "Answer" }]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM agent_question_jobs").get()!.n, 1);
    reopened.clear("student");
    assert.throws(() => reopened.questions.asset("student", turn.id, asset.id), /不存在/);
  } finally { db.close(); }
});

test("failed history transaction commits neither metadata, attachments nor background work", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const repository = new ConversationRepository(db);
    const turn = repository.begin("student", { messages: [{ role: "user", content: "Explain", image }] });
    const asset: QuestionAsset = { id: randomUUID(), sourcePosition: 0, box: { x1: 0, y1: 0, x2: 1000, y2: 1000 }, width: 1, height: 1, image };
    assert.throws(() => turn.complete("Answer", () => { throw new Error("Synthetic commit failure"); }, { meta: meta(randomUUID(), asset.id), assets: [asset] }), /Synthetic/);
    turn.release();
    for (const table of ["agent_messages", "agent_question_assets", "agent_question_jobs"])
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n, 0);
  } finally { db.close(); }
});

test("private question drafts survive failed projection and restart but cannot cross owners", () => {
  const db = new DatabaseSync(":memory:");
  try {
    let repository = new ConversationRepository(db);
    const request = { messages: [{ role: "user" as const, content: "Explain", image }] };
    const turn = repository.begin("student", request);
    const execution = repository.executions.start("student", turn.id, request, turn.revision);
    const state = { meta: meta(randomUUID()), assets: [] };
    repository.questions.saveDraft("student", turn.id, execution, state);
    assert.throws(() => turn.complete("Answer", () => { throw new Error("Projection failed"); }, state), /Projection/);
    turn.release();
    repository = new ConversationRepository(db);
    assert.deepEqual(repository.questions.draft("student", turn.id, execution), state);
    assert.equal(repository.questions.draft("other", turn.id, execution), undefined);
    assert.equal(repository.detail("student", turn.id).messages.length, 0);
    const resumed = repository.begin("student", { ...request, conversationId: turn.id });
    resumed.complete("Answer", () => repository.questions.forgetDraft("student", execution), state); resumed.release();
    assert.deepEqual(repository.detail("student", turn.id).messages[0].meta, state.meta);
    assert.equal(repository.questions.draft("student", turn.id, execution), undefined);
  } finally { db.close(); }
});

for (const recovery of ["chat", "resume", "shared-resume"]) test(`real SDK ${recovery} recovery keeps prepared assets and annotations without repeating model or crop calls`, async t => {
  t.mock.method(console, "error", () => {});
  let crops = 0;
  const shared = recovery === "shared-resume", imageId = randomUUID();
  const crop = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAACAAMBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z", submitted = shared ? crop.replace(/=+$/, '') : image;
  const box = { x1: 0, y1: 0, x2: 1000, y2: 1000 };
  const server = createServer(async (request, response) => {
    let body = ""; for await (const chunk of request) body += chunk;
    response.setHeader("Content-Type", "application/json");
    if (request.url === '/originals/attach') return response.end(JSON.stringify({ imageId }));
    if (request.url === '/originals/read') return response.end(JSON.stringify({ image: crop }));
    assert.equal(Buffer.from(JSON.parse(body).image.split(',')[1], 'base64').toString('base64'), Buffer.from(submitted.split(',')[1], 'base64').toString('base64')); crops++;
    response.end(JSON.stringify({ images: [{ box, width: 1, height: 1, image: crop }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const db = new DatabaseSync(":memory:");
  try {
    const repository = new ConversationRepository(db);
    let step = 0;
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    const model = new MockLanguageModelV4({ doStream: async () => {
      const current = step++;
      const input = current === 0 ? { imagePosition: 0, regions: [box] } : { problems: [{ subject: 2, statement: "2 + 2 = ?", sourcePositions: [0],
        assetIds: [JSON.parse(String(db.prepare("SELECT state FROM agent_question_drafts LIMIT 1").get()!.state)).assets[0].id],
        attempt: { position: 0, quote: "5" }, outcome: "incorrect", evidence: "2 + 2 = 4, not the supplied 5.", knowledgePoints: [] }] };
      const parts: LanguageModelV4StreamPart[] = current < 2 ? [{ type: "tool-call", toolCallId: `q-${current}`, toolName: current === 0 ? "prepare_question_images" : "record_questions", input: JSON.stringify(input) }]
        : [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "The answer is 4" }, { type: "text-end", id: "t" }];
      parts.push({ type: "finish", finishReason: { unified: current < 2 ? "tool-calls" : "stop", raw: undefined }, usage });
      return { stream: new ReadableStream({ start(controller) { for (const part of parts) controller.enqueue(part); controller.close(); } }) };
    } });
    const app = createApp({ model, conversations: repository, questionsEnabled: true, learningUrl: `http://127.0.0.1:${address.port}/` });
    const headers = () => ({ "Content-Type": "application/json", Accept: "text/event-stream", "X-Agent-Owner": "student", [LEARNING_TOKEN_HEADER]: "a".repeat(64), ...(shared && { "X-Ruoyu-Shared-Originals": "1" }) });
    const messages = [{ role: "user", content: "2 + 2 = 5", image: submitted }];
    db.exec("CREATE TRIGGER reject_question_answer BEFORE INSERT ON agent_messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT, 'projection'); END");
    const first = await app.request("/api/v1/tutoring/chat", { method: "POST", headers: headers(), body: JSON.stringify({ messages }) });
    const id = first.headers.get("X-Conversation-Id")!, execution = first.headers.get("X-Execution-Id")!;
    assert.match(await first.text(), /CONVERSATION_SAVE_FAILED/); assert.equal(crops, 1); assert.equal(step, 3);
    assert.equal(repository.detail("student", id).messages.length, 0);
    if (shared) {
      const state = String(db.prepare('SELECT state FROM agent_question_drafts').get()!.state);
      assert.ok(state.includes(imageId)); assert.ok(!state.includes('/9j/2Q=='));
      const failed = await (await app.request(`/api/v1/tutoring/executions/${execution}`, { headers: headers() })).json();
      assert.equal(failed.input.image, crop);
    }
    db.exec("DROP TRIGGER reject_question_answer");
    const retry = await app.request(recovery === "chat" ? "/api/v1/tutoring/chat" : `/api/v1/tutoring/executions/${execution}/resume`, {
      method: "POST", headers: headers(), body: JSON.stringify(recovery === "chat" ? { conversationId: id, messages } : {}) });
    assert.match(await retry.text(), /event: done/); assert.equal(step, 3); assert.equal(crops, 1);
    const saved = repository.detail("student", id); assert.equal(saved.messages[0].meta?.problems[0].outcome, "incorrect");
    const asset = saved.messages[0].meta!.problems[0].assetIds[0]; assert.equal(repository.questions.asset("student", id, asset).width, 1);
    if (shared) {
      assert.ok(String(db.prepare('SELECT image FROM agent_question_assets').get()!.image).includes(imageId));
      const detail = await (await app.request(`/api/v1/tutoring/conversations/${id}/assets/${asset}`, { headers: headers() })).json();
      assert.equal(detail.image, crop);
    }
    assert.equal(db.prepare("SELECT count(*) n FROM agent_question_jobs").get()!.n, 1);
  } finally { db.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
