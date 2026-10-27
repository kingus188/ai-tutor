import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness, type ConversationId } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai";
import { TutoringStorage } from "../src/modules/tutoring/durable-storage";

function database() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE tutoring_conversations(id TEXT PRIMARY KEY); INSERT INTO tutoring_conversations VALUES ('one'), ('two')");
  return db;
}

test("durable storage reopens the exact Harness transcript without mixing conversations", async () => {
  const db = database();
  try {
    const storage = new TutoringStorage(db, "one");
    const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, BACKGROUND_CONTEXT);
    const root = await harness.root(BACKGROUND_CONTEXT);
    await root.submit({ type: "write", entry: { kind: "test.history", model: [{ role: "user", content: "saved input", timestamp: 1 }] } }, BACKGROUND_CONTEXT);
    await harness.close(BACKGROUND_CONTEXT);
    const reopened = await Harness.open(new TutoringStorage(db, "one"), { models: createModels(), registry: createRegistry() }, BACKGROUND_CONTEXT);
    const restored = await reopened.root(BACKGROUND_CONTEXT);
    assert.equal((await restored.context(BACKGROUND_CONTEXT)).messages[0]?.content, "saved input");
    // Replayed IDs must not collide with subsequent entries.
    await restored.submit({ type: "write", entry: { kind: "test.more", model: [{ role: "user", content: "next input", timestamp: 2 }] } }, BACKGROUND_CONTEXT);
    assert.equal((await restored.context(BACKGROUND_CONTEXT)).messages.length, 2);
    await reopened.close(BACKGROUND_CONTEXT);
    const isolated = await Harness.open(new TutoringStorage(db, "two"), { models: createModels(), registry: createRegistry() }, BACKGROUND_CONTEXT);
    assert.deepEqual((await (await isolated.root(BACKGROUND_CONTEXT)).context(BACKGROUND_CONTEXT)).messages, []);
    await isolated.close(BACKGROUND_CONTEXT);
  } finally { db.close(); }
});

test("a stale storage writer fails before changing its in-memory view", async () => {
  const db = database();
  try {
    const first = new TutoringStorage(db, "one");
    const stale = new TutoringStorage(db, "one");
    const id = await first.mintId<ConversationId>();
    await first.commit([{ type: "conversation", value: { id } }], BACKGROUND_CONTEXT);
    await assert.rejects(stale.commit([], BACKGROUND_CONTEXT), /changed by another writer/);
    assert.equal(await stale.conversation(id, BACKGROUND_CONTEXT), undefined);
  } finally { db.close(); }
});

test("deleting a business conversation cascades its durable journal", async () => {
  const db = database();
  try {
    const storage = new TutoringStorage(db, "one");
    await storage.commit([], BACKGROUND_CONTEXT);
    db.prepare("DELETE FROM tutoring_conversations WHERE id=?").run("one");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tutoring_durable_commits").get()?.n, 0);
  } finally { db.close(); }
});
