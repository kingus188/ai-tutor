import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { TutoringStorage } from "../src/modules/tutoring/durable-storage";
import { testRepository } from "./support/database";

test("replay fails closed for unsupported envelopes and a journal exceeding the operation read budget", async t => {
  const { SharedOriginals } = await import('../src/modules/tutoring/shared-originals');
  const { randomUUID } = await import('node:crypto');
  const { db, conversations: repo } = await testRepository(t);
  const turn = await repo.begin('owner', { messages:[{ role:'user', content:'input' }] }); turn.release();
  await db.run('INSERT INTO agent_durable_commits VALUES ($1, $2, 1, $3)', [turn.id, 1, JSON.stringify({ version: 9, originalIds: [], writes: [] })]);
  await assert.rejects(TutoringStorage.open(db, turn.id), /Unsupported.*envelope/);
  const ids = Array.from({length:81}, () => randomUUID());
  await db.run('UPDATE agent_durable_commits SET writes=$1', [JSON.stringify({ version:1, originalIds:[ids[0],...ids], writes:[] })]);
  const originals = new SharedOriginals(turn.id, 'http://fixture.test/', 'e'.repeat(64), false, new AbortController().signal);
  let reads = 0; t.mock.method(globalThis,'fetch', async () => { reads++; return Response.json({ image:'data:image/png;base64,QUJD' }); });
  await assert.rejects(TutoringStorage.prepareReplay(db, turn.id, originals), { code: 'SHARED_ORIGINAL_READ_LIMIT' });
  assert.equal(reads, 80);
});

test("a stale durable writer fails without changing its local state or another session", async (t) => {
  const { db, conversations: repository } = await testRepository(t);
  const firstTurn = await repository.begin("owner", { messages: [{ role: "user", content: "one" }] });
  const secondTurn = await repository.begin("owner", { messages: [{ role: "user", content: "two" }] });
  const first = await TutoringStorage.open(db, firstTurn.id);
  const stale = await TutoringStorage.open(db, firstTurn.id);
  const id = await first.mintId<ConversationId>();
  await first.commit([{ type: "conversation", value: { id } }], BACKGROUND_CONTEXT);
  await assert.rejects(stale.commit([], BACKGROUND_CONTEXT), /changed by another writer/);
  assert.equal(await stale.conversation(id, BACKGROUND_CONTEXT), undefined);
  const isolated = await TutoringStorage.open(db, secondTurn.id);
  assert.equal(await isolated.conversation(id, BACKGROUND_CONTEXT), undefined);
  firstTurn.release(); secondTurn.release();
});
