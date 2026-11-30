import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { inventory } from "./inventory-originals.mjs";

test("counts inline original bytes per student, not per conversation; never counts crops or message text as originals", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "original-inventory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "fixture.sqlite");
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE agent_conversations(id TEXT,owner_id TEXT, deleted_at INTEGER);
    CREATE TABLE agent_messages(conversation_id TEXT, image TEXT);
    CREATE TABLE agent_executions(conversation_id TEXT,request TEXT);
    CREATE TABLE agent_durable_commits(conversation_id TEXT,format INTEGER,writes TEXT);
    CREATE TABLE agent_question_assets(conversation_id TEXT,image TEXT);
    CREATE TABLE agent_question_drafts(conversation_id TEXT,state TEXT);`);
  const empty = inventory(file).conversations;
  assert.equal(empty.meanDecodedBytes, null);
  assert.equal(empty.softDeletedByteFraction, null);
  const image = "data:image/png;base64,YWJj";
  for (const [id, key, deleted] of [
    ["a", "1", null],
    ["b", "1", 1],
    ["c", "2", null],
    ["d", null, null],
  ]) {
    db.prepare("INSERT INTO agent_conversations VALUES(?,?,?)").run(
      id,
      key ? `ruoyu:student:${key.repeat(64)}` : "standalone",
      deleted,
    );
    db.prepare("INSERT INTO agent_messages VALUES(?,?)").run(id, image);
  }
  db.prepare("INSERT INTO agent_executions VALUES(?,?)").run(
    "a",
    JSON.stringify({ messages: [{ role: "user", image, content: image }] }),
  );
  db.prepare("INSERT INTO agent_durable_commits VALUES(?,1,?)").run(
    "a",
    JSON.stringify([
      {
        type: "entry",
        value: {
          kind: "pi.user",
          model: [
            {
              role: "user",
              content: [
                { type: "image", mimeType: "image/png", data: "YWJj" },
                { type: "text", text: image },
              ],
            },
          ],
        },
      },
    ]),
  );
  db.prepare("INSERT INTO agent_question_assets VALUES(?,?)").run("a", image);
  db.prepare("INSERT INTO agent_question_drafts VALUES(?,?)").run(
    "a",
    JSON.stringify({ assets: [{ image }] }),
  );
  db.prepare(
    "INSERT INTO agent_conversations VALUES('text-only','standalone',NULL)",
  ).run();
  db.prepare("INSERT INTO agent_question_assets VALUES('orphan',?)").run(image);
  db.close();
  const result = inventory(file);
  assert.deepEqual(result.conversations, {
    count: 5,
    softDeletedCount: 1,
    decodedBytes: 24,
    meanDecodedBytes: 24 / 5,
    softDeletedDecodedBytes: 3,
    softDeletedByteFraction: 3 / 24,
    unattributedDecodedBytes: 3,
  });
  assert.deepEqual(result.originals, {
    occurrences: 5,
    decodedBytes: 15,
    uniqueStudentImages: 2,
    uniqueDecodedBytes: 6,
    softDeletedOccurrenceBytes: 3,
    unmappedOccurrences: 1,
  });
  assert.equal(result.derivedOccurrenceBytes, 9);
  assert.deepEqual(result.byTable.agent_durable_commits, {
    occurrences: 1,
    decodedBytes: 3,
    softDeletedOccurrenceBytes: 0,
  });
  assert.deepEqual(result.byTable.agent_messages, {
    occurrences: 4,
    decodedBytes: 12,
    softDeletedOccurrenceBytes: 3,
  });
  assert.doesNotMatch(JSON.stringify(result), /YWJj|ruoyu:student|standalone/);
  const broken = new DatabaseSync(file);
  broken
    .prepare("INSERT INTO agent_durable_commits VALUES(?,99,?)")
    .run("a", "[]");
  broken.close();
  assert.throws(() => inventory(file), /unsupported durable format/);
  const invalid = new DatabaseSync(file);
  invalid
    .prepare("UPDATE agent_messages SET image=? WHERE conversation_id='a'")
    .run("data:image/jpeg;base64,YQ=");
  invalid.close();
  assert.throws(() => inventory(file), /invalid inline image/);
});
