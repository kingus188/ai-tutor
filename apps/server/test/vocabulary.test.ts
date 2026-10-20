import assert from "node:assert/strict";
import { test } from "node:test";
import { schedule, hideLetters, newCard } from "../src/modules/vocabulary/fsrs";
import { LexarborClient } from "../src/modules/vocabulary/lexarbor";
import { AppError } from '../src/http/errors';

test("FSRS-6 initializes exact stability and learning steps without mutating input", () => {
  const card = newCard(0); const result = schedule(card, 3, 0);
  assert.equal(result.stability, 2.3065); assert.equal(result.state, 1);
  assert.equal(result.learningStep, 1); assert.equal(result.due, 600000);
  assert.equal(card.reps, 0); assert.equal(card.state, 0);
  const graduated = schedule(result, 3, 600000);
  assert.equal(graduated.state, 2); assert.equal(graduated.learningStep, null);
  assert.ok(graduated.due >= 86400000);
});
test("Review forgetting records lapse and relearning; same-day success cannot reduce stability", () => {
  const card = { ...newCard(0), state: 2 as const, stability: 10, difficulty: 5, lastReviewedAt: 0, reps: 8 };
  const forgotten = schedule(card, 1, 86400000 * 20);
  assert.equal(forgotten.state, 3); assert.equal(forgotten.lapses, 1);
  assert.equal(forgotten.due, 86400000 * 20 + 600000);
  assert.ok(forgotten.stability! < 10);
  assert.ok(schedule(card, 3, 60000).stability! >= 10);
});
test("Fill letters keeps segment initials and punctuation and hides rounded forty percent", () => {
  const result = hideLetters("ice-cream", () => 0);
  assert.ok(result); assert.equal(result.pattern[0], "i"); assert.equal(result.pattern[4], "c");
  assert.equal(result.pattern[3], "-"); assert.equal(result.answers.length, 3);
  assert.equal(hideLetters("go"), null);
});
test("Missing Lexarbor configuration is an explicit dependency failure", async () => {
  await assert.rejects(new LexarborClient({}).get("api/vocabulary-books/all"), (error: unknown) => {
    assert.ok(error instanceof AppError); assert.equal(error.status, 503); return true;
  });
});
test("Lexarbor rejects redirects, wrong envelopes and non-JSON", async () => {
  for (const response of [new Response("no", {status:302}), new Response('{"success":false,"data":{}}'), new Response("not json")]) {
    const client = new LexarborClient({lexarborBaseUrl:"https://catalog.example",fetch:async () => response});
    await assert.rejects(client.get("api/vocabulary-books/all"));
  }
});
