import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { MockLanguageModelV4 } from "ai/test";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { QuestionOrganizer } from "../src/modules/tutoring/question-organizer";
import type { QuestionAnnotation } from "@ai-tutor/shared/question-meta";
import { createApp } from "../src/app";

const question = (): QuestionAnnotation => ({ id: randomUUID(), subject: 2, statement: "2 + 2 = ?", sourcePositions: [0], assetIds: [],
  attempt: { position: 0, quote: "5" }, outcome: "incorrect", evidence: "2 + 2 = 4; the student answered 5.", knowledgePoints: [] });

test("saved annotations organize without another model call; exports replay with stable event identity", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    let repository = new ConversationRepository(db);
    const turn = repository.begin("student", { messages: [{ role: "user", content: "2 + 2 = 5" }] });
    const operation = randomUUID(), execution = randomUUID();
    repository.questions.bindOperation(operation, "student", turn.id, execution, 0);
    turn.complete("The answer is 4", undefined, { meta: { version: 1, status: "prepared", problems: [question()] }, assets: [] }); turn.release();
    repository = new ConversationRepository(db);
    const model = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("No additional model call expected"); } });
    await new QuestionOrganizer(repository, model, "ordinary").run();
    const exported = repository.questions.exportOperation("student", operation);
    assert.equal(exported.status, "completed");
    assert.deepEqual(repository.questions.exportOperation("student", operation), exported);
    assert.equal(model.doGenerateCalls.length, 0);
    assert.deepEqual(repository.questions.exportOperation("other", operation), { status: "pending" });
    repository.clear("student");
    assert.deepEqual(repository.questions.exportOperation("student", operation), { status: "stopped" });
  } finally { db.close(); }
});

test("an unanswered worksheet photo exports as unknown, not as a wrong attempt", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const repository = new ConversationRepository(db);
    const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC";
    const crop = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8Af3//2Q==";
    const turn = repository.begin("student", {
      messages: [{ role: "user", content: "请告诉我答案", image }],
    });
    const operation = randomUUID(), assetId = randomUUID();
    repository.questions.bindOperation(operation, "student", turn.id, randomUUID(), 0);
    const annotation: QuestionAnnotation = {
      id: randomUUID(), subject: 2, statement: "2 + 2 = ?", sourcePositions: [0],
      assetIds: [assetId], outcome: "unknown", knowledgePoints: ["加法"],
    };
    turn.complete("照片上没看到你的作答，可以先试一步。", undefined, {
      meta: { version: 1, status: "prepared", problems: [annotation] },
      assets: [{ id: assetId, sourcePosition: 0, box: { x1: 0, y1: 0, x2: 1000, y2: 1000 }, width: 1, height: 1, image: crop }],
    });
    turn.release();
    const model = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("Prepared photo should not need another model call"); } });
    await new QuestionOrganizer(repository, model, "ordinary").run();
    const key = "s".repeat(64);
    const app = createApp({ model, conversations: repository, collectionToken: key });
    const response = await app.request(`/api/v1/tutoring/question-operations/${operation}`, {
      headers: { "X-Agent-Owner": "student", "X-Question-Collection-Key": key },
    });
    assert.equal(response.status, 200);
    const { status, result } = await response.json();
    assert.equal(status, "completed");
    assert.deepEqual(result.events.map(({ question }: { question: QuestionAnnotation }) => question), [annotation]);
    assert.deepEqual(result.assets.map(({ id, image }: { id: string; image: string }) => ({ id, image })), [{ id: assetId, image: crop }]);
    assert.equal(model.doGenerateCalls.length, 0);
  } finally { db.close(); }
});

test("plain text fallback uses the explicit ordinary model and never fabricates an attempt", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const repository = new ConversationRepository(db);
    const turn = repository.begin("student", { messages: [{ role: "user", content: "How do I solve 2 + 2?" }] });
    const operation = randomUUID(); repository.questions.bindOperation(operation, "student", turn.id, randomUUID(), 0);
    turn.complete("4", undefined, { meta: { version: 1, status: "pending", problems: [] }, assets: [] }); turn.release();
    const model = new MockLanguageModelV4({ doGenerate: async () => ({ content: [{ type: "text", text: JSON.stringify([{ ...question(), id: undefined, attempt: undefined, outcome: "unknown", evidence: undefined }]) }],
      finishReason: { unified: "stop", raw: undefined }, warnings: [], usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } } }) });
    await new QuestionOrganizer(repository, model, "ordinary").run();
    assert.equal(repository.questions.exportOperation("student", operation).status, "completed");
    assert.equal(model.doGenerateCalls.length, 1);
    assert.equal(model.doGenerateCalls[0].providerOptions?.aiTutor?.model, "ordinary");
    const result = repository.questions.exportOperation("student", operation) as { status: string; result: { events: { question: QuestionAnnotation }[] } };
    assert.equal(result.result.events[0].question.outcome, "unknown"); assert.equal(result.result.events[0].question.attempt, undefined);
  } finally { db.close(); }
});

test("invalid extracted attempts preserve chat and retry finitely; cleared conversations cannot publish late work", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const repository = new ConversationRepository(db);
    const turn = repository.begin("student", { messages: [{ role: "user", content: "Explain" }] });
    turn.complete("Saved answer", undefined, { meta: { version: 1, status: "pending", problems: [] }, assets: [] }); turn.release();
    const model = new MockLanguageModelV4({ doGenerate: async () => { repository.clear("student"); throw new Error("Cancelled during extraction"); } });
    await new QuestionOrganizer(repository, model, "ordinary").run();
    assert.equal(repository.questions.claim(), undefined);
    assert.equal(db.prepare("SELECT content FROM agent_messages WHERE role='assistant'").get()!.content, "Saved answer");
  } finally { db.close(); }
});

test("unknown follow-ups preserve earlier evidence and an explicit correction retracts only its own attempt", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const repository = new ConversationRepository(db), firstQuestion = question();
    const model = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("Saved metadata needs no model"); } });
    const organizer = new QuestionOrganizer(repository, model, "ordinary");
    let conversation: string | undefined;
    async function save(content: string, q: QuestionAnnotation, position: number) {
      const turn = repository.begin("student", { conversationId: conversation, messages: [{ role: "user", content }] }); conversation = turn.id;
      const operation = randomUUID(); repository.questions.bindOperation(operation, "student", turn.id, randomUUID(), position);
      turn.complete("Explanation", undefined, { meta: { version: 1, status: "prepared", problems: [q] }, assets: [] }); turn.release(); await organizer.run(); return operation;
    }
    const a = await save("2 + 2 = 5", firstQuestion, 0);
    const b = await save("My answer is 6", { ...firstQuestion, attempt: { position: 2, quote: "6" } }, 2);
    await save("Why?", { ...firstQuestion, attempt: undefined, outcome: "unknown", evidence: undefined }, 4);
    const events = (op: string) => (repository.questions.exportOperation("student", op) as { result: { events: unknown[] } }).result.events;
    assert.equal(events(a).length, 1); assert.equal(events(b).length, 1);
    await save("The second judgment was mistaken", { ...firstQuestion, attempt: { position: 2, quote: "6" }, outcome: "correct", retractsMistake: true, evidence: "Correction of the second attempted answer only" }, 6);
    assert.equal(events(a).length, 1); assert.equal(events(b).length, 0);
    const key = "s".repeat(64), app = createApp({ model, conversations: repository, collectionToken: key });
    const path = `/api/v1/tutoring/question-operations/${a}`;
    assert.equal((await app.request(path, { headers: { "X-Agent-Owner": "student" } })).status, 401);
    const headers = { "X-Agent-Owner": "student", "X-Question-Collection-Key": key };
    const full = await (await app.request(path, { headers })).json();
    const checked = await (await app.request(path + "?checkOnly=true", { headers })).json();
    assert.deepEqual(checked, { status: "completed", fingerprint: full.fingerprint }); assert.match(checked.fingerprint, /^[a-f0-9]{64}$/);
    assert.deepEqual(await (await app.request(path, { headers: { ...headers, "X-Agent-Owner": "other" } })).json(), { status: "pending" });
  } finally { db.close(); }
});

test("an extraction completing after a later turn cannot backfill stale question identities", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const repository = new ConversationRepository(db), turn = repository.begin("student", { messages: [{ role: "user", content: "How?" }] });
    turn.complete("Saved answer", undefined, { meta: { version: 1, status: "pending", problems: [] }, assets: [] }); turn.release();
    const model = new MockLanguageModelV4({ doGenerate: async () => {
      const later = repository.begin("student", { conversationId: turn.id, messages: [{ role: "user", content: "Another question" }] }); later.complete("Another answer"); later.release();
      return { content: [{ type: "text", text: "[]" }], finishReason: { unified: "stop", raw: undefined }, warnings: [],
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } } };
    } });
    await new QuestionOrganizer(repository, model, "ordinary").run();
    assert.equal(repository.detail("student", turn.id).messages[0].meta?.status, "pending");
    const job = db.prepare("SELECT status,error_code FROM agent_question_jobs").get()!; assert.equal(job.status, "failed"); assert.equal(job.error_code, "SOURCE_CHANGED");
  } finally { db.close(); }
});
