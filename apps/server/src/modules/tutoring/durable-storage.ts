import type { DatabaseSync } from "node:sqlite";
import type { Context } from "@earendil-works/chord";
import {
  MemoryStorage,
  type Seq,
  type StorageWrite,
} from "@earendil-works/pi-durable";
import {
  imageIdOf,
  restoredImage,
  type SharedOriginals,
} from "./shared-originals";

// The SDK always sees its original image blocks, including on restart. Store only the
// bytes of recognized image blocks by reference; text and tool arguments stay untouched.
export function encodeJournal(
  writes: readonly StorageWrite[],
  originals?: Pick<SharedOriginals, "stored">,
) {
  if (!originals) return JSON.stringify(writes);
  const refs = new Set<string>();
  const encoded = JSON.stringify(writes, (_key, value) => {
    if (value?.type !== "image" || typeof value.data !== "string") return value;
    const ref = originals.stored(`data:${value.mimeType};base64,${value.data}`);
    const id = imageIdOf(ref);
    if (!id) return value;
    refs.add(id);
    return { ...value, data: ref };
  });
  return refs.size
    ? `{"version":1,"originalIds":${JSON.stringify([...refs])},"writes":${encoded}}`
    : encoded;
}

export class TutoringStorage extends MemoryStorage {
  private sequence = 0;

  static install(db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_durable_commits (
      conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, format INTEGER NOT NULL CHECK(format=1), writes TEXT NOT NULL,
      PRIMARY KEY(conversation_id,seq)
    )`);
  }

  static async prepareReplay(
    db: DatabaseSync,
    conversationId: string,
    originals: SharedOriginals,
  ) {
    this.install(db);
    const rows = db
      .prepare(
        `SELECT DISTINCT i.value AS id FROM agent_durable_commits c, json_each(c.writes,'$.originalIds') i WHERE c.conversation_id=?`,
      )
      .all(conversationId);
    for (const row of rows) await originals.read(String(row.id));
  }

  constructor(
    private readonly db: DatabaseSync,
    private readonly conversationId: string,
    private readonly originals?: SharedOriginals,
  ) {
    super();
    TutoringStorage.install(db);
    for (const row of db
      .prepare(
        "SELECT seq,format,writes FROM agent_durable_commits WHERE conversation_id=? ORDER BY seq",
      )
      .all(conversationId)) {
      if (row.format !== 1)
        throw new Error("Unsupported Agent durable journal format");
      const record = JSON.parse(String(row.writes), (_key, value) => {
        if (
          value?.type !== "image" ||
          typeof value.data !== "string" ||
          !imageIdOf(value.data)
        )
          return value;
        const restored = restoredImage(value.data, originals);
        const image = originals!.modelImage(restored);
        return { ...value, data: image.slice(image.indexOf(",") + 1) };
      });
      if (
        !Array.isArray(record) &&
        (record?.version !== 1 ||
          !Array.isArray(record.originalIds) ||
          !Array.isArray(record.writes))
      )
        throw new Error("Unsupported Agent durable journal envelope");
      const writes: StorageWrite[] = Array.isArray(record)
        ? record
        : record.writes;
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
        encodeJournal(prepared.writes, this.originals),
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
