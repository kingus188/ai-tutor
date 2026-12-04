import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { QuestionDraft, questionTools } from "../src/modules/tutoring/question-tools";
import type { QuestionAnnotation } from "@ai-tutor/shared/question-meta";

const photo = "data:image/png;base64,AA==";
const box = { x1: 0, y1: 0, x2: 1000, y2: 1000 };
const question = { subject: 2, statement: "x+1=3", sourcePositions: [0], assetIds: [] as string[], outcome: "unknown" as const, knowledgePoints: [] };
const options = { toolCallId: "fixture", messages: [], context: undefined };

test("metadata requires actual student evidence and rejects fabricated identities and source images", async () => {
  const draft = new QuestionDraft([{ role: "user", content: "Explain x+1=3" }, { role: "assistant", content: "x=2" }, { role: "user", content: "I answered x=3" }], () => { throw new Error("No owned asset"); });
  await assert.rejects(() => draft.record([{ ...question, id: randomUUID() }]), /Unknown/);
  await assert.rejects(() => draft.record([{ ...question, sourcePositions: [1] }]), /actual user/);
  await assert.rejects(() => draft.record([{ ...question, outcome: "incorrect", attempt: { position: 2, quote: "x=4" }, evidence: "Comparison" }]), /actual words/);
  await assert.rejects(() => draft.record([{ ...question, outcome: "incorrect", evidence: "Tutor suspects a common error" }]), /evidence/);
  const [saved] = await draft.record([{ ...question, outcome: "incorrect", attempt: { position: 2, quote: "x=3" }, evidence: "Substitution gives 4 rather than 3", referenceAnswer: "x=2" }]);
  assert.equal(saved.outcome, "incorrect"); assert.equal(draft.finish().meta.problems[0].attempt?.quote, "x=3");
  const image = new QuestionDraft([{ role: "user", content: "Explain", image: photo }], () => { throw new Error("No owned asset"); });
  await assert.rejects(() => image.record([question]), /Prepare/);
  await assert.rejects(() => image.record([{ ...question, assetIds: [randomUUID()] }]), /Unknown/);
});

test("question preparation uses actual conversation bytes and memoizes the selected region without leaking tokens", async () => {
  let calls = 0;
  const draft = new QuestionDraft([{ role: "user", content: "Explain", image: photo }], () => { throw new Error("No owned asset"); });
  const tools = questionTools("https://portal.fixture.test/api/ai-tutor/learning/", "a".repeat(64), draft, async (url, init) => {
    calls++; assert.equal(String(url), "https://portal.fixture.test/api/ai-tutor/learning/questions/prepare");
    assert.deepEqual(JSON.parse(String(init?.body)), { image: photo, regions: [box] });
    assert.equal(init?.redirect, "error");
    return new Response(JSON.stringify({ images: [{ box, width: 10, height: 10, image: "data:image/jpeg;base64,/9j/2Q==" }] }), { headers: { "Content-Type": "application/json" } });
  });
  const first = await tools.prepare_question_images!.execute!({ imagePosition: 0, regions: [box] }, options);
  const repeated = await tools.prepare_question_images!.execute!({ imagePosition: 0, regions: [box] }, options);
  assert.deepEqual(first, repeated); assert.equal(calls, 1); assert.equal(draft.assets.size, 1);
  await draft.record([{ ...question, assetIds: [...draft.assets.keys()] }]);
  assert.equal(draft.finish().meta.status, "prepared"); assert.equal(draft.finish().assets.length, 1);
  assert.ok(!JSON.stringify(tools).includes("a".repeat(64))); assert.ok(!JSON.stringify(first).includes("base64"));
  await assert.rejects(tools.prepare_question_images!.execute!({ imagePosition: 1, regions: [box] }, options), /actual user/);
});

test("preparing the second photo first retains both full-history source positions", async () => {
  const second = "data:image/png;base64,AQ==";
  const draft = new QuestionDraft([
    { role: "user", content: "Start" }, { role: "assistant", content: "Go ahead" },
    { role: "user", content: "", image: photo }, { role: "user", content: "Compare", image: second },
  ], () => { throw new Error("No stored assets"); });
  const sent: string[] = [];
  const tools = questionTools("https://portal.fixture.test/", "a".repeat(64), draft, async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)).image);
    return Response.json({ images: [{ box, width: 10, height: 10, image: "data:image/jpeg;base64,/9j/2Q==" }] });
  });
  for (const imagePosition of [3, 2])
    await tools.prepare_question_images!.execute!({ imagePosition, regions: [box] }, options);
  assert.deepEqual(sent, [second, photo]);
  assert.deepEqual([...draft.assets.values()].map(asset => asset.sourcePosition), [3, 2]);
});

test("follow-up keeps the existing question identity and source asset; unanswered questions remain unknown", async () => {
  const previous: QuestionAnnotation = { ...question, id: randomUUID() };
  const draft = new QuestionDraft([{ role: "user", content: "Explain", meta: { version: 1, status: "prepared", problems: [previous] } }, { role: "assistant", content: "x=2" }, { role: "user", content: "Why?" }], () => { throw new Error("No image"); });
  await draft.record([{ ...question, id: previous.id }]); assert.equal(draft.finish().meta.problems[0].id, previous.id);
  assert.equal(draft.finish().meta.problems[0].outcome, "unknown");
  const empty = new QuestionDraft([{ role: "user", content: "How?" }], () => { throw new Error("No image"); });
  assert.deepEqual(empty.finish(), { meta: { version: 1, status: "pending", problems: [] }, assets: [] });
});

test("cumulative prepared-image budget is rejected at the tool boundary while accepted drafts remain intact", async () => {
  const draft = new QuestionDraft([{ role: "user", content: "Photo", image: photo }], () => { throw new Error("No image"); });
  const first = { id: randomUUID(), sourcePosition: 0, box, width: 10, height: 10, image: "data:image/jpeg;base64," + "A".repeat(4_500_000) };
  await draft.addAssets([first]);
  const accepted = draft.finish();
  await assert.rejects(draft.addAssets([{ ...first, id: randomUUID() }]), /turn budget/);
  assert.deepEqual(draft.finish(), accepted);
  const restored = new QuestionDraft(draft.messages, () => { throw new Error("No image"); }, undefined, accepted);
  assert.deepEqual(restored.finish(), accepted);
});
