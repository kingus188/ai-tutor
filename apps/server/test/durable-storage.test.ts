import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { openAgentDatabase } from "../src/infra/db/agent.database";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { TutoringStorage } from "../src/modules/tutoring/durable-storage";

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
