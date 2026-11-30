import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { rewriteHeld } from "./rewrite-held-originals.mts";

const hash = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
test("offline conversion needs the exact student and conversation hold, is idempotent, and never rewrites crops or user text by resemblance", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      `CREATE TABLE agent_conversations(id TEXT PRIMARY KEY,owner_id TEXT); CREATE TABLE agent_messages(conversation_id TEXT, image TEXT); CREATE TABLE agent_executions(conversation_id TEXT,request TEXT,status TEXT); CREATE TABLE agent_durable_commits(conversation_id TEXT,format INTEGER,writes TEXT); CREATE TABLE agent_question_assets(conversation_id TEXT,image TEXT); CREATE TABLE agent_question_drafts(conversation_id TEXT,state TEXT);`,
    );
    const studentId = randomUUID(),
      conversationId = randomUUID(),
      other = randomUUID(),
      imageId = randomUUID();
    const owner = "ruoyu:student:" + hash(studentId),
      image = "data:image/png;base64,YWJj";
    for (const id of [conversationId, other]) {
      db.prepare("insert into agent_conversations values (?,?)").run(id, owner);
      db.prepare("insert into agent_messages values (?,?)").run(id, image);
    }
    const add = db.prepare("insert into agent_executions values (?,?,?)");
    add.run(
      conversationId,
      JSON.stringify({ messages: [{ role: "user", image, content: image }] }),
      "completed",
    );
    db.prepare("insert into agent_durable_commits values (?,1,?)").run(
      conversationId,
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
                ],
              },
            ],
          },
        },
      ]),
    );
    db.prepare("insert into agent_question_assets values (?,?)").run(
      conversationId,
      "data:image/png;base64,Y3JvcA==",
    );
    db.prepare("insert into agent_question_drafts values (?,?)").run(
      conversationId,
      JSON.stringify({ assets: [{ image }] }),
    );
    const hold = {
      studentId,
      conversationId,
      imageId,
      sha256: hash("abc"),
      mimeType: "image/png",
      byteLength: 3,
    };
    assert.equal(
      rewriteHeld(db, [{ ...hold, studentId: randomUUID() }]).changedRows,
      0,
    );
    assert.throws(
      () =>
        rewriteHeld(db, [
          hold,
          { ...hold, conversationId: other, sha256: hash("different") },
        ]),
      /conflicting holds/,
    );
    assert.throws(
      () =>
        rewriteHeld(db, [
          hold,
          { ...hold, conversationId: other, imageId: randomUUID() },
        ]),
      /conflicting holds/,
    );
    const result = rewriteHeld(db, [hold]);
    assert.equal(result.changedRows, 4);
    assert.equal(result.matchedConversations, 1);
    assert.equal(
      db
        .prepare("select image from agent_messages where conversation_id=?")
        .get(other)!.image,
      image,
    );
    assert.equal(
      db
        .prepare("select image from agent_messages where conversation_id=?")
        .get(conversationId)!.image,
      "original:" + imageId,
    );
    const message = JSON.parse(
      String(db.prepare("select request from agent_executions").get()!.request),
    ).messages[0];
    assert.equal(message.content, image);
    assert.equal(message.image, "original:" + imageId);
    assert.doesNotMatch(
      String(
        db.prepare("select writes from agent_durable_commits").get()!.writes,
      ),
      /YWJj/,
    );
    assert.equal(rewriteHeld(db, [hold]).changedRows, 0);
    db.prepare("insert into agent_durable_commits values (?,1,?)").run(
      conversationId,
      '{"version":99,"writes":[],"originalIds":[]}',
    );
    assert.throws(() => rewriteHeld(db, [hold]), /unsupported journal/);
    add.run(other, '{"messages":[]}', "running");
    assert.throws(() => rewriteHeld(db, [hold]), /running execution/);
  } finally {
    db.close();
  }
});
