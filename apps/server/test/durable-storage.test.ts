import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { openAgentDatabase } from "../src/infra/db/agent.database";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { TutoringStorage } from "../src/modules/tutoring/durable-storage";

test("replay fails closed for unsupported envelopes and a journal exceeding the operation read budget", async t => {
  const { SharedOriginals } = await import('../src/modules/tutoring/shared-originals');
  const { randomUUID } = await import('node:crypto');
  const db = openAgentDatabase(':memory:'); t.after(() => db.close());
  const repo = new ConversationRepository(db);
  const turn = repo.begin('owner', { messages:[{ role:'user', content:'input' }] }); turn.release();
  const insert = db.prepare('INSERT INTO agent_durable_commits VALUES (?, ?, 1, ?)');
  insert.run(turn.id, 1, JSON.stringify({ version: 9, originalIds: [], writes: [] }));
  assert.throws(() => new TutoringStorage(db,turn.id), /Unsupported.*envelope/);
  const ids = Array.from({length:81}, () => randomUUID());
  db.prepare('UPDATE agent_durable_commits SET writes=?').run(JSON.stringify({ version:1, originalIds:[ids[0],...ids], writes:[] }));
  const originals = new SharedOriginals(turn.id, 'http://fixture.test/', 'e'.repeat(64), false, new AbortController().signal);
  let reads = 0; t.mock.method(globalThis,'fetch', async () => { reads++; return Response.json({ image:'data:image/png;base64,QUJD' }); });
  await assert.rejects(TutoringStorage.prepareReplay(db, turn.id, originals), { code: 'SHARED_ORIGINAL_READ_LIMIT' });
  assert.equal(reads, 80);
});

test("a stale durable writer fails without changing its local state or another session", async () => {
  const db = openAgentDatabase(":memory:");
  try {
    const repository = new ConversationRepository(db);
    const firstTurn = repository.begin("owner", { messages: [{ role: "user", content: "one" }] });
    const secondTurn = repository.begin("owner", { messages: [{ role: "user", content: "two" }] });
    const first = new TutoringStorage(db, firstTurn.id);
    const stale = new TutoringStorage(db, firstTurn.id);
    const id = await first.mintId<ConversationId>();
    await first.commit([{ type: "conversation", value: { id } }], BACKGROUND_CONTEXT);
    await assert.rejects(stale.commit([], BACKGROUND_CONTEXT), /changed by another writer/);
    assert.equal(await stale.conversation(id, BACKGROUND_CONTEXT), undefined);
    const isolated = new TutoringStorage(db, secondTurn.id);
    assert.equal(await isolated.conversation(id, BACKGROUND_CONTEXT), undefined);
    firstTurn.release(); secondTurn.release();
  } finally { db.close(); }
});
