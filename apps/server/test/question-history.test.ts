import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import type { QuestionAsset, QuestionMeta } from "@ai-tutor/shared/question-meta";
import { createServer } from "node:http";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { createApp } from "../src/app";
import { LEARNING_TOKEN_HEADER } from "../src/modules/tutoring/learning-tools";
import { seedLegacyHidden, rejectInserts, testDatabase } from "./support/database";

const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC";
const meta = (id: string, assetId?: string): QuestionMeta => ({ version: 1, status: "prepared", problems: [{ id, subject: 2, statement: "x + 1 = 3", sourcePositions: [0], assetIds: assetId ? [assetId] : [], outcome: "unknown", knowledgePoints: [] }] });

test("history retains metadata and separate owned images across repository reopen without changing legacy messages", async (t) => {
  const db = await testDatabase(t);
  try {
    const repository = await new ConversationRepository(db).init();
    const turn = await repository.begin("student", { messages: [{ role: "user", content: "Explain", image }] });
    const asset: QuestionAsset = { id: randomUUID(), sourcePosition: 0, box: { x1: 0, y1: 0, x2: 1000, y2: 1000 }, width: 1, height: 1, image };
    const annotation = meta(randomUUID(), asset.id);
    await turn.complete("x = 2", undefined, { meta: annotation, assets: [asset] }); turn.release();
    const reopened = await new ConversationRepository(db).init();
    const detail = await reopened.detail("student", turn.id);
    assert.deepEqual(detail.messages[0].meta, annotation); assert.equal(detail.messages[0].position, 0);
    assert.equal(detail.messages[1].meta, undefined);
    assert.deepEqual(await reopened.questions.asset("student", turn.id, asset.id), asset);
    await assert.rejects(async () => await reopened.questions.asset("other", turn.id, asset.id), /不存在/);
    const legacy = await reopened.begin("student", { messages: [{ role: "user", content: "Old-style question" }] });
    await legacy.complete("Answer"); legacy.release();
    assert.deepEqual((await reopened.detail("student", legacy.id)).messages, [{ role: "user", content: "Old-style question" }, { role: "assistant", content: "Answer" }]);
    assert.equal((await db.one<any>("SELECT count(*) AS n FROM agent_question_jobs"))!.n, 1);
    await seedLegacyHidden(db, turn.id);
    await assert.rejects(async () => await reopened.questions.asset("student", turn.id, asset.id), /不存在/);
  } finally { await db.close(); }
});

test("failed history transaction commits neither metadata, attachments nor background work", async (t) => {
  const db = await testDatabase(t);
  try {
    const repository = await new ConversationRepository(db).init();
    const turn = await repository.begin("student", { messages: [{ role: "user", content: "Explain", image }] });
    const asset: QuestionAsset = { id: randomUUID(), sourcePosition: 0, box: { x1: 0, y1: 0, x2: 1000, y2: 1000 }, width: 1, height: 1, image };
    await assert.rejects(async () => await turn.complete("Answer", () => { throw new Error("Synthetic commit failure"); }, { meta: meta(randomUUID(), asset.id), assets: [asset] }), /Synthetic/);
    turn.release();
    for (const table of ["agent_messages", "agent_question_assets", "agent_question_jobs"])
      assert.equal((await db.one<any>(`SELECT count(*) AS n FROM ${table}`))!.n, 0);
  } finally { await db.close(); }
});

test("private question drafts survive failed projection and restart but cannot cross owners", async (t) => {
  const db = await testDatabase(t);
  try {
    let repository = await new ConversationRepository(db).init();
    const request = { messages: [{ role: "user" as const, content: "Explain", image }] };
    const turn = await repository.begin("student", request);
    const execution = await repository.executions.start("student", turn.id, request, turn.revision);
    const state = { meta: meta(randomUUID()), assets: [] };
    await repository.questions.saveDraft("student", turn.id, execution, state);
    await assert.rejects(async () => await turn.complete("Answer", async () => { throw new Error("Projection failed"); }, state), /Projection/);
    turn.release();
    repository = await new ConversationRepository(db).init();
    assert.deepEqual(await repository.questions.draft("student", turn.id, execution), state);
    assert.equal(await repository.questions.draft("other", turn.id, execution), undefined);
    assert.equal((await repository.detail("student", turn.id)).messages.length, 0);
    const resumed = await repository.begin("student", { ...request, conversationId: turn.id });
    await resumed.complete("Answer", (tx) => repository.questions.forgetDraft(tx, "student", execution), state); resumed.release();
    assert.deepEqual((await repository.detail("student", turn.id)).messages[0].meta, state.meta);
    assert.equal(await repository.questions.draft("student", turn.id, execution), undefined);
  } finally { await db.close(); }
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
  const db = await testDatabase(t);
  try {
    const repository = await new ConversationRepository(db).init();
    let step = 0;
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    const model = new MockLanguageModelV4({ doStream: async () => {
      const current = step++;
      const input = current === 0 ? { imagePosition: 0, regions: [box] } : { problems: [{ subject: 2, statement: "2 + 2 = ?", sourcePositions: [0],
        assetIds: [JSON.parse(String((await db.one<any>("SELECT state FROM agent_question_drafts LIMIT 1"))!.state)).assets[0].id],
        attempt: { position: 0, quote: "5" }, outcome: "incorrect", evidence: "2 + 2 = 4, not the supplied 5.", knowledgePoints: [] }] };
      const parts: LanguageModelV4StreamPart[] = current < 2 ? [{ type: "tool-call", toolCallId: `q-${current}`, toolName: current === 0 ? "prepare_question_images" : "record_questions", input: JSON.stringify(input) }]
        : [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "The answer is 4" }, { type: "text-end", id: "t" }];
      parts.push({ type: "finish", finishReason: { unified: current < 2 ? "tool-calls" : "stop", raw: undefined }, usage });
      return { stream: new ReadableStream({ start(controller) { for (const part of parts) controller.enqueue(part); controller.close(); } }) };
    } });
    const app = createApp({ model, conversations: repository, questionsEnabled: true, learningUrl: `http://127.0.0.1:${address.port}/` });
    const headers = () => ({ "Content-Type": "application/json", Accept: "text/event-stream", "X-Agent-Owner": "student", [LEARNING_TOKEN_HEADER]: "a".repeat(64), ...(shared && { "X-Ruoyu-Shared-Originals": "1" }) });
    const messages = [{ role: "user", content: "2 + 2 = 5", image: submitted }];
    const allowAnswers = await rejectInserts(db, "agent_messages", "NEW.role='assistant'", "projection");
    const first = await app.request("/api/v1/tutoring/chat", { method: "POST", headers: headers(), body: JSON.stringify({ messages }) });
    const id = first.headers.get("X-Conversation-Id")!, execution = first.headers.get("X-Execution-Id")!;
    assert.match(await first.text(), /CONVERSATION_SAVE_FAILED/); assert.equal(crops, 1); assert.equal(step, 3);
    assert.equal((await repository.detail("student", id)).messages.length, 0);
    if (shared) {
      const state = String((await db.one<any>('SELECT state FROM agent_question_drafts'))!.state);
      assert.ok(state.includes(imageId)); assert.ok(!state.includes('/9j/2Q=='));
      const failed = await (await app.request(`/api/v1/tutoring/executions/${execution}`, { headers: headers() })).json();
      assert.equal(failed.input.image, crop);
    }
    await allowAnswers();
    const retry = await app.request(recovery === "chat" ? "/api/v1/tutoring/chat" : `/api/v1/tutoring/executions/${execution}/resume`, {
      method: "POST", headers: headers(), body: JSON.stringify(recovery === "chat" ? { conversationId: id, messages } : {}) });
    assert.match(await retry.text(), /event: done/); assert.equal(step, 3); assert.equal(crops, 1);
    const saved = await repository.detail("student", id); assert.equal(saved.messages[0].meta?.problems[0].outcome, "incorrect");
    const asset = saved.messages[0].meta!.problems[0].assetIds[0]; assert.equal((await repository.questions.asset("student", id, asset)).width, 1);
    if (shared) {
      assert.ok(String((await db.one<any>('SELECT image FROM agent_question_assets'))!.image).includes(imageId));
      const detail = await (await app.request(`/api/v1/tutoring/conversations/${id}/assets/${asset}`, { headers: headers() })).json();
      assert.equal(detail.image, crop);
    }
    assert.equal((await db.one<any>("SELECT count(*) n FROM agent_question_jobs"))!.n, 1);
  } finally { await db.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
