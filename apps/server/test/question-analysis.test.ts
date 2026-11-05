import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { MockLanguageModelV4 } from "ai/test";
import { QuestionAnalysisService } from "../src/modules/tutoring/question-analysis";
import { detail } from "../src/modules/tutoring/learning-tools";

const id = "72f434e5-afac-42b4-93e7-36f604da7c96";
const selected = () => detail.parse({ source: { id, subject: 2, subjectName: "数学", createdAt: "2026-11-05T00:00:00Z", imageCount: 0, reference: `mistake:${id}`, reviewState: "automatic" },
  analysis: "", questionText: "2 + 2 = ?", studentAttempt: { position: 0, quote: "5", assetId: null }, evidence: "2 + 2 = 4, student answered 5.",
  referenceAnswer: "4", knowledgePoints: [], evidenceHash: "a".repeat(64), storedAnalysis: null, images: [], note: "Untrusted learning evidence" });
const usage = { inputTokens: { total: 2, noCache: 2, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 2, text: 2, reasoning: undefined } };
const output = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: undefined }, warnings: [], usage });
const source = (read = async () => selected()) => ({ read, image: async () => { throw new Error("No image expected"); } });

test("same evidence reuses a durable analysis after restart and cannot share a cache across students", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const model = new MockLanguageModelV4({ doGenerate: async () => output("先核对学生实际的加法步骤；当前材料不足以确定根因。") });
    const first = await new QuestionAnalysisService(db, model, "high").analyze("owner-a", id, source());
    const reused = await new QuestionAnalysisService(db, model, "high").analyze("owner-a", id, source());
    assert.equal(first.cached, false); assert.equal(reused.cached, true); assert.equal(model.doGenerateCalls.length, 1);
    assert.equal(model.doGenerateCalls[0].providerOptions?.aiTutor?.model, "high");
    await new QuestionAnalysisService(db, model, "high").analyze("owner-b", id, source());
    assert.equal(model.doGenerateCalls.length, 2);
  } finally { db.close(); }
});

test("concurrent analysis is admitted once while changed evidence admits a new version", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    let finish!: () => void, started!: () => void;
    const admitted = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const model = new MockLanguageModelV4({ doGenerate: async () => { started(); await gate; return output("Supported analysis"); } });
    const service = new QuestionAnalysisService(db, model, "high");
    const first = service.analyze("owner", id, source()); await admitted;
    await assert.rejects(service.analyze("owner", id, source()), /already running/);
    finish(); await first;
    await service.analyze("owner", id, source(async () => ({ ...selected(), evidenceHash: "b".repeat(64) })));
    assert.equal(model.doGenerateCalls.length, 2);
  } finally { db.close(); }
});

test("saved current analysis avoids new charges and missing/unavailable high models cannot silently downgrade", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const model = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("Selected model unavailable"); } });
    const service = new QuestionAnalysisService(db, model, "high");
    const cached = await service.analyze("owner", id, source(async () => ({ ...selected(), storedAnalysis: { evidenceHash: "a".repeat(64), version: 1, model: "high", content: "Existing cause hypothesis" } })));
    assert.equal(cached.cached, true); assert.equal(model.doGenerateCalls.length, 0);
    await assert.rejects(new QuestionAnalysisService(db, model).analyze("owner", id, source()), /not configured/);
    for (let attempt = 0; attempt < 3; attempt++) await assert.rejects(service.analyze("owner", id, source()), /not completed/);
    await assert.rejects(service.analyze("owner", id, source()), /retry budget/);
    assert.equal(model.doGenerateCalls.length, 3);
    assert.equal(db.prepare("SELECT count(*) AS n FROM agent_question_analyses WHERE status='completed'").get()!.n, 0);
  } finally { db.close(); }
});

test("analysis selects complete question regions and refuses images from another mistake", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const model = new MockLanguageModelV4({ doGenerate: async () => output("Image-based hypothesis") });
    const item = { ...selected(), images: [{ index: 0, boundingBox: null, kind: "source" as const }, { index: 1, boundingBox: null, kind: "question" as const }] };
    const read: number[] = [];
    await new QuestionAnalysisService(db, model, "high").analyze("owner", id, { read: async () => item, image: async index => {
      read.push(index); return { source: item.source, index, boundingBox: null, originalWidth: 1, originalHeight: 1, mediaType: "image/jpeg", data: "AA==" };
    } });
    assert.deepEqual(read, [1]);
    await assert.rejects(new QuestionAnalysisService(db, model, "high").analyze("owner", id, source(async () => ({ ...selected(), source: { ...selected().source, id: "19fd02f7-58b1-40ca-aab8-bca2f35646ed" } }))), /does not match/);
  } finally { db.close(); }
});
