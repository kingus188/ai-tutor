import type { Database } from "../../infra/db/database";
import type { Context } from "@earendil-works/chord";
import {
  MemoryStorage,
  type Seq,
  type StorageWrite,
} from "@earendil-works/pi-durable";
import {
  imageRefOf,
  restoredImage,
  type SharedOriginals,
} from "./shared-originals";

const journalImages = (writes: readonly StorageWrite[]) => {
  const images: string[] = [];
  JSON.stringify(writes, (_key, value) => {
    if (value?.type === "image" && typeof value.data === "string")
      images.push(`data:${value.mimeType};base64,${value.data}`);
    return value;
  });
  return images;
};

// The SDK always sees its original image blocks, including on restart. Store only the
// bytes of recognized image blocks by reference; text and tool arguments stay untouched.
// Envelope version 1 lists shared-original IDs; version 2, used once the journal also
// holds AI Tutor's own stored images, lists every reference (original:... or blob:...).
export function encodeJournal(
  writes: readonly StorageWrite[],
  originals?: Pick<SharedOriginals, "stored">,
) {
  if (!originals) return JSON.stringify(writes);
  const refs = new Set<string>();
  const encoded = JSON.stringify(writes, (_key, value) => {
    if (value?.type !== "image" || typeof value.data !== "string") return value;
    const ref = originals.stored(`data:${value.mimeType};base64,${value.data}`);
    if (!imageRefOf(ref)) return value;
    refs.add(ref);
    return { ...value, data: ref };
  });
  if (!refs.size) return encoded;
  const all = [...refs];
  // Version 1 stays the shape for shared originals alone, which older tools read.
  return all.every((ref) => ref.startsWith("original:"))
    ? `{"version":1,"originalIds":${JSON.stringify(all.map((ref) => ref.slice(9)))},"writes":${encoded}}`
    : `{"version":2,"refs":${JSON.stringify(all)},"writes":${encoded}}`;
}

/** References an envelope lists, for both envelope versions. */
function envelopeRefs(record: { originalIds?: unknown; refs?: unknown }) {
  if (Array.isArray(record.refs)) return record.refs.map(String);
  if (Array.isArray(record.originalIds))
    return record.originalIds.map((id) => `original:${String(id)}`);
  return [];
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
    // Legacy journals are bare JSON arrays; only envelopes list references. Parsed
    // here rather than cast to jsonb, which rejects the \u0000 escapes JSON allows.
    const rows = await db.query<{ writes: string }>(
      `SELECT writes FROM agent_durable_commits
      WHERE conversation_id=$1 AND left(writes, 1)='{'`,
      [conversationId],
    );
    const refs = new Set<string>();
    for (const row of rows)
      for (const ref of envelopeRefs(JSON.parse(row.writes))) refs.add(ref);
    for (const ref of refs) {
      const valid = imageRefOf(ref);
      if (!valid)
        throw new Error("Unsupported Agent durable journal reference");
      await originals.read(valid);
    }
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
          !imageRefOf(value.data)
        )
          return value;
        const restored = restoredImage(value.data, originals);
        const image = originals!.modelImage(restored);
        return { ...value, data: image.slice(image.indexOf(",") + 1) };
      });
      if (
        !Array.isArray(record) &&
        (!Array.isArray(record?.writes) ||
          !(
            (record.version === 1 && Array.isArray(record.originalIds)) ||
            (record.version === 2 && Array.isArray(record.refs))
          ))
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
    // Image bytes go to the object store before the journal that references them.
    if (this.originals)
      for (const image of journalImages(writes))
        await this.originals.keep(image);
    // The uploads may outlast a stop or deadline: never commit for an aborted turn.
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
