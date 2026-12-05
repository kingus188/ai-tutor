import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { MockLanguageModelV4 } from "ai/test";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { QuestionOrganizer } from "../src/modules/tutoring/question-organizer";
import type { QuestionAnnotation } from "@ai-tutor/shared/question-meta";
import { createApp } from "../src/app";
import { testDatabase } from "./support/database";
import type { Database } from "../src/infra/db/database";

const question = (): QuestionAnnotation => ({ id: randomUUID(), subject: 2, statement: "2 + 2 = ?", sourcePositions: [0], assetIds: [],
  attempt: { position: 0, quote: "5" }, outcome: "incorrect", evidence: "2 + 2 = 4; the student answered 5.", knowledgePoints: [] });

// Emenda conversation collection (operation export) was retired; organization results stay in the job row.
const job = async (db: Database) => {
  const row = (await db.one<any>("SELECT status,result FROM agent_question_jobs"))!;
  return { status: String(row.status), events: row.result ? (JSON.parse(String(row.result)) as { events: { question: QuestionAnnotation }[] }).events : [] };
};

test("saved annotations organize without another model call", async (t) => {
  const db = await testDatabase(t);
  try {
    let repository = await new ConversationRepository(db).init();
    const turn = await repository.begin("student", { messages: [{ role: "user", content: "2 + 2 = 5" }] });
    const annotation = question();
    await turn.complete("The answer is 4", undefined, { meta: { version: 1, status: "prepared", problems: [annotation] }, assets: [] }); turn.release();
    repository = await new ConversationRepository(db).init();
    const model = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("No additional model call expected"); } });
    await new QuestionOrganizer(repository, model, "ordinary").run();
    const organized = await job(db);
    assert.equal(organized.status, "completed");
    assert.deepEqual(organized.events.map(({ question }) => question), [annotation]);
    assert.equal(model.doGenerateCalls.length, 0);
    await repository.clear("student");
    assert.deepEqual(await repository.questions.status("student", turn.id), []);
  } finally { await db.close(); }
});

test("an unanswered worksheet photo organizes as unknown, not as a wrong attempt", async (t) => {
  const db = await testDatabase(t);
  try {
    const repository = await new ConversationRepository(db).init();
    const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC";
    const crop = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8Af3//2Q==";
    const turn = await repository.begin("student", {
      messages: [{ role: "user", content: "请告诉我答案", image }],
    });
    const assetId = randomUUID();
    const annotation: QuestionAnnotation = {
      id: randomUUID(), subject: 2, statement: "2 + 2 = ?", sourcePositions: [0],
      assetIds: [assetId], outcome: "unknown", knowledgePoints: ["加法"],
    };
    await turn.complete("照片上没看到你的作答，可以先试一步。", undefined, {
      meta: { version: 1, status: "prepared", problems: [annotation] },
      assets: [{ id: assetId, sourcePosition: 0, box: { x1: 0, y1: 0, x2: 1000, y2: 1000 }, width: 1, height: 1, image: crop }],
    });
    turn.release();
    const model = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("Prepared photo should not need another model call"); } });
    await new QuestionOrganizer(repository, model, "ordinary").run();
    const organized = await job(db);
    assert.equal(organized.status, "completed");
    assert.deepEqual(organized.events.map(({ question }) => question), [annotation]);
    assert.equal((await repository.questions.asset("student", turn.id, assetId)).width, 1);
    assert.equal(model.doGenerateCalls.length, 0);
  } finally { await db.close(); }
});

test("plain text fallback uses the explicit ordinary model and never fabricates an attempt", async (t) => {
  const db = await testDatabase(t);
  try {
    const repository = await new ConversationRepository(db).init();
    const turn = await repository.begin("student", { messages: [{ role: "user", content: "How do I solve 2 + 2?" }] });
    await turn.complete("4", undefined, { meta: { version: 1, status: "pending", problems: [] }, assets: [] }); turn.release();
    const model = new MockLanguageModelV4({ doGenerate: async () => ({ content: [{ type: "text", text: JSON.stringify([{ ...question(), id: undefined, attempt: undefined, outcome: "unknown", evidence: undefined }]) }],
      finishReason: { unified: "stop", raw: undefined }, warnings: [], usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } } }) });
    await new QuestionOrganizer(repository, model, "ordinary").run();
    const organized = await job(db);
    assert.equal(organized.status, "completed");
    assert.equal(model.doGenerateCalls.length, 1);
    assert.equal(model.doGenerateCalls[0].maxOutputTokens, undefined);
    assert.equal(model.doGenerateCalls[0].providerOptions?.aiTutor?.model, "ordinary");
    assert.equal(organized.events[0].question.outcome, "unknown"); assert.equal(organized.events[0].question.attempt, undefined);
  } finally { await db.close(); }
});

test("invalid extracted attempts preserve chat and retry finitely; cleared conversations cannot publish late work", async (t) => {
  const db = await testDatabase(t);
  try {
    const repository = await new ConversationRepository(db).init();
    const turn = await repository.begin("student", { messages: [{ role: "user", content: "Explain" }] });
    await turn.complete("Saved answer", undefined, { meta: { version: 1, status: "pending", problems: [] }, assets: [] }); turn.release();
    const model = new MockLanguageModelV4({ doGenerate: async () => { await repository.clear("student"); throw new Error("Cancelled during extraction"); } });
    await new QuestionOrganizer(repository, model, "ordinary").run();
    assert.equal(await repository.questions.claim(), undefined);
    assert.equal((await db.one<any>("SELECT content FROM agent_messages WHERE role='assistant'"))!.content, "Saved answer");
  } finally { await db.close(); }
});

test("an extraction completing after a later turn cannot backfill stale question identities", async (t) => {
  const db = await testDatabase(t);
  try {
    const repository = await new ConversationRepository(db).init(), turn = await repository.begin("student", { messages: [{ role: "user", content: "How?" }] });
    await turn.complete("Saved answer", undefined, { meta: { version: 1, status: "pending", problems: [] }, assets: [] }); turn.release();
    const model = new MockLanguageModelV4({ doGenerate: async () => {
      const later = await repository.begin("student", { conversationId: turn.id, messages: [{ role: "user", content: "Another question" }] }); await later.complete("Another answer"); later.release();
      return { content: [{ type: "text", text: "[]" }], finishReason: { unified: "stop", raw: undefined }, warnings: [],
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } } };
    } });
    await new QuestionOrganizer(repository, model, "ordinary").run();
    assert.equal((await repository.detail("student", turn.id)).messages[0].meta?.status, "pending");
    const job = (await db.one<any>("SELECT status,error_code FROM agent_question_jobs"))!; assert.equal(job.status, "failed"); assert.equal(job.error_code, "SOURCE_CHANGED");
  } finally { await db.close(); }
});

test("the retired Emenda operation export route is not mapped", async (t) => {
  const db = await testDatabase(t);
  try {
    const model = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("No model call expected"); } });
    const app = createApp({ model, conversations: await new ConversationRepository(db).init() });
    const response = await app.request(`/api/v1/tutoring/question-operations/${randomUUID()}`, {
      headers: { "X-Agent-Owner": "student", "X-Question-Collection-Key": "s".repeat(64) },
    });
    assert.equal(response.status, 404);
  } finally { await db.close(); }
});
