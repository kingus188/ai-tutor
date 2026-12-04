import type { Database } from "../../infra/db/database";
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

interface CommitRow {
  seq: number;
  format: number;
  writes: string;
}

export class TutoringStorage extends MemoryStorage {
  private sequence = 0;

  static async prepareReplay(
    db: Database,
    conversationId: string,
    originals: SharedOriginals,
  ) {
    // Legacy journals are bare JSON arrays; only envelopes list original IDs. Parsed
    // here rather than cast to jsonb, which rejects the \u0000 escapes JSON allows.
    const rows = await db.query<{ writes: string }>(
      `SELECT writes FROM agent_durable_commits
      WHERE conversation_id=$1 AND left(writes, 1)='{'`,
      [conversationId],
    );
    const ids = new Set<string>();
    for (const row of rows) {
      const record = JSON.parse(row.writes) as { originalIds?: unknown };
      if (Array.isArray(record.originalIds))
        for (const id of record.originalIds) ids.add(String(id));
    }
    for (const id of ids) await originals.read(id);
  }

  /** Load the conversation's committed journal; the database is not touched again until commit. */
  static async open(
    db: Database,
    conversationId: string,
    originals?: SharedOriginals,
  ) {
    const rows = await db.query<CommitRow>(
      "SELECT seq,format,writes FROM agent_durable_commits WHERE conversation_id=$1 ORDER BY seq",
      [conversationId],
    );
    return new TutoringStorage(db, conversationId, rows, originals);
  }

  private constructor(
    private readonly db: Database,
    private readonly conversationId: string,
    rows: CommitRow[],
    private readonly originals?: SharedOriginals,
  ) {
    super();
    for (const row of rows) {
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
    // Serialized with other transactions, so the sequence check and insert cannot interleave.
    const changed = await this.db.transaction((tx) =>
      tx.run(
        `INSERT INTO agent_durable_commits(conversation_id,seq,format,writes)
      SELECT $1,$2,1,$3 WHERE (SELECT COALESCE(MAX(seq),0) FROM agent_durable_commits WHERE conversation_id=$1)=$4`,
        [
          this.conversationId,
          prepared.seq,
          encodeJournal(prepared.writes, this.originals),
          this.sequence,
        ],
      ),
    );
    if (changed !== 1)
      throw new Error("Agent durable state changed by another writer");
    prepared.apply();
    this.sequence = prepared.seq;
    return prepared.seq;
  }
}
