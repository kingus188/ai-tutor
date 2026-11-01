import type { DatabaseSync } from "node:sqlite";
import type { Context } from "@earendil-works/chord";
import {
  MemoryStorage,
  type Seq,
  type StorageWrite,
} from "@earendil-works/pi-durable";

// Replay the SDK's immutable commits; no SQL transaction spans an await.
export class TutoringStorage extends MemoryStorage {
  private sequence = 0;

  constructor(
    private readonly db: DatabaseSync,
    private readonly conversationId: string,
  ) {
    super();
    db.exec(`CREATE TABLE IF NOT EXISTS agent_durable_commits (
      conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, format INTEGER NOT NULL CHECK(format=1), writes TEXT NOT NULL,
      PRIMARY KEY(conversation_id,seq)
    )`);
    for (const row of db
      .prepare(
        "SELECT seq,format,writes FROM agent_durable_commits WHERE conversation_id=? ORDER BY seq",
      )
      .all(conversationId)) {
      if (row.format !== 1)
        throw new Error("Unsupported Agent durable journal format");
      const writes: StorageWrite[] = JSON.parse(String(row.writes));
      this.prepareCommit(writes, Number(row.seq) as Seq).apply();
      this.sequence = Number(row.seq);
    }
  }

  override async commit(
    writes: readonly StorageWrite[],
    context: Context,
  ): Promise<Seq> {
    context.abortSignal?.throwIfAborted();
    const prepared = this.prepareCommit(writes);
    const changed = this.db
      .prepare(
        `
      INSERT INTO agent_durable_commits(conversation_id,seq,format,writes)
      SELECT ?,?,1,? WHERE (SELECT COALESCE(MAX(seq),0) FROM agent_durable_commits WHERE conversation_id=?)=?
    `,
      )
      .run(
        this.conversationId,
        prepared.seq,
        JSON.stringify(prepared.writes),
        this.conversationId,
        this.sequence,
      );
    if (changed.changes !== 1)
      throw new Error("Agent durable state changed by another writer");
    prepared.apply();
    this.sequence = prepared.seq;
    return prepared.seq;
  }
}
