import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import type { Database, Queryable } from "../infra/db/database";
import type { ObjectStore } from "../infra/storage/object-store";
import {
  blobKey,
  imageRefOf,
  blobReference,
} from "../modules/tutoring/shared-originals";

/**
 * Offline import of SQLite snapshots (AGENT/LEARNING databases of earlier releases)
 * into PostgreSQL and the image object store. Every source row is merged three-way
 * against the target and a ledger of the hash each row had when imported:
 *
 * - absent in the target: inserted;
 * - identical: recorded only;
 * - changed only in the source since its import: the target is updated;
 * - changed only in the target: the target is kept;
 * - changed on both sides, or a different row under the same identity: a conflict.
 *
 * A conversation and everything under it commit in one transaction, or not at all
 * when any of its rows conflicts, so a re-run after an interruption or a commit
 * failure continues where it stopped. Images are written before the rows that
 * reference them; content addressing makes rewriting them harmless.
 *
 * The report carries identifiers, counts and hashes only, never student text.
 */

export interface ImportSource {
  /** Stable name of the source database across runs, e.g. "agent" or "learning". */
  label: string;
  path: string;
}

export interface ImportOptions {
  db: Database;
  store: ObjectStore;
  sources: ImportSource[];
  /** Compute the report without writing to PostgreSQL or the object store. */
  dryRun?: boolean;
  log?: (line: string) => void;
}

type Row = Record<string, unknown>;
type Merge = "3way" | "append" | "target" | "max";
interface Spec {
  table: string;
  key: string[];
  columns: string[];
  defaults?: Row;
  merge: Merge;
  /** Rows of one conversation, selected by this column. */
  conversation?: string;
  /** Source order, so identity columns follow the original order. */
  order?: string;
}

const CONVERSATION: Spec = {
  table: "agent_conversations",
  key: ["id"],
  columns: [
    "id",
    "owner_id",
    "title",
    "created_at",
    "updated_at",
    "revision",
    "deleted_at",
  ],
  defaults: { revision: 0, deleted_at: null },
  merge: "3way",
};
// Children of a conversation, in foreign-key order.
const CHILDREN: Spec[] = [
  {
    table: "agent_messages",
    key: ["conversation_id", "position"],
    columns: [
      "conversation_id",
      "position",
      "role",
      "content",
      "image",
      "meta",
    ],
    defaults: { meta: null },
    merge: "3way",
    conversation: "conversation_id",
    order: "position",
  },
  {
    table: "agent_executions",
    key: ["id"],
    columns: [
      "id",
      "owner_id",
      "conversation_id",
      "status",
      "request",
      "base_revision",
      "answer",
      "error_code",
      "process_key",
      "updated_at",
      "start_order",
    ],
    defaults: { answer: "", error_code: null },
    merge: "3way",
    conversation: "conversation_id",
    order: "start_order,rowid",
  },
  {
    table: "agent_durable_commits",
    key: ["conversation_id", "seq"],
    columns: ["conversation_id", "seq", "format", "writes"],
    merge: "3way",
    conversation: "conversation_id",
    order: "seq",
  },
  {
    table: "agent_question_assets",
    key: ["id"],
    columns: [
      "id",
      "owner_id",
      "conversation_id",
      "source_position",
      "descriptor",
      "image",
    ],
    merge: "3way",
    conversation: "conversation_id",
    order: "rowid",
  },
  {
    table: "agent_question_jobs",
    key: ["id"],
    columns: [
      "id",
      "owner_id",
      "conversation_id",
      "position",
      "status",
      "attempts",
      "next_attempt_at",
      "error_code",
      "updated_at",
      "result",
    ],
    defaults: {
      result: null,
      attempts: 0,
      next_attempt_at: 0,
      error_code: null,
    },
    merge: "3way",
    conversation: "conversation_id",
    order: "rowid",
  },
  {
    table: "agent_question_drafts",
    key: ["execution_id"],
    columns: [
      "execution_id",
      "owner_id",
      "conversation_id",
      "state",
      "input_key",
    ],
    defaults: { input_key: "" },
    merge: "3way",
    conversation: "conversation_id",
    order: "rowid",
  },
  {
    table: "agent_memory_sources",
    key: ["owner_id", "conversation_id", "position"],
    columns: ["owner_id", "conversation_id", "position", "processed_at"],
    merge: "3way",
    conversation: "conversation_id",
    order: "rowid",
  },
];
// Rows outside conversations, imported after all conversations.
const OTHERS: Spec[] = [
  {
    table: "agent_memories",
    key: ["id"],
    columns: [
      "id",
      "owner_id",
      "content",
      "kind",
      "provenance",
      "status",
      "source_conversation_id",
      "source_position",
      "source_quote",
      "version",
      "updated_at",
    ],
    defaults: {
      provenance: "conversation",
      status: "active",
      source_conversation_id: null,
      source_position: null,
      source_quote: null,
      version: 1,
    },
    merge: "3way",
    order: "rowid",
  },
  // A counter that only invalidates memory snapshots: the larger value is safe.
  {
    table: "agent_memory_revisions",
    key: ["owner_id"],
    columns: ["owner_id", "revision"],
    merge: "max",
  },
  {
    table: "llm_calls",
    key: ["id"],
    columns: [
      "at",
      "operation",
      "model_id",
      "model",
      "mode",
      "status",
      "error",
      "attempt",
      "first_output_ms",
      "duration_ms",
      "input_tokens",
      "output_tokens",
    ],
    defaults: {
      first_output_ms: null,
      input_tokens: null,
      output_tokens: null,
    },
    merge: "append",
    order: "id",
  },
  {
    table: "llm_model_settings",
    key: ["id"],
    columns: ["id", "value", "updated_at", "updated_by"],
    merge: "3way",
  },
  {
    table: "llm_model_settings_audit",
    key: ["id"],
    columns: ["at", "actor_id", "actor_name", "before", "after"],
    merge: "append",
    order: "id",
  },
  // Today's quota counters belong to the running service: never overwritten.
  {
    table: "llm_daily_usage",
    key: ["id"],
    columns: ["id", "day", "calls"],
    merge: "target",
  },
  {
    table: "llm_model_daily_usage",
    key: ["model_id"],
    columns: ["model_id", "day", "calls"],
    merge: "target",
  },
];
const MIGRATED = new Set(
  [CONVERSATION, ...CHILDREN, ...OTHERS].map((spec) => spec.table),
);
// Agent tables a former release dropped itself; nothing reads them.
const RETIRED = new Set([
  "agent_question_operations",
  "agent_question_analyses",
]);

type TableStatus = "migrated" | "archived" | "unknown";
export interface TableReport {
  table: string;
  status: TableStatus;
  rows: number;
  /** Rows of the table in the target after the run (all sources and live data). */
  targetRows?: number;
  inserted?: number;
  identical?: number;
  updated?: number;
  deleted?: number;
  keptTarget?: number;
  conflicts?: number;
}
export interface Discrepancy {
  source: string;
  kind:
    | "conflict"
    | "orphan"
    | "undecodable-image"
    | "invalid-value"
    | "owner-mismatch"
    | "unknown-table"
    | "verification";
  table?: string;
  /** Row identity (IDs and positions only). */
  key?: string;
  detail: string;
}
export interface ImportReport {
  version: 1;
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  sources: {
    label: string;
    /** The file given with --source, to match against the archived copy. */
    sourceSha256: string;
    /** The consistent copy the import read (includes committed WAL content). */
    snapshotSha256: string;
    tables: TableReport[];
    conversations: {
      source: number;
      committed: number;
      unchanged: number;
      conflicted: number;
    };
  }[];
  images: {
    stored: number;
    sharedOriginals: number;
    verified: number;
    /** Uploaded for a conversation that was then not imported (conflict or bad image). */
    unreferenced: number;
  };
  reconciliation: {
    /** Source conversations without a target row (conflicted ones excluded). */
    missingConversations: number;
    /** Conversations whose message order, roles, text hashes or images differ. */
    mismatchedConversations: number;
  };
  discrepancies: Discrepancy[];
  /** Imported, but worth a look (e.g. owner-mismatch); does not affect `ok`. */
  warnings: Discrepancy[];
}

class ConflictError extends Error {}

/**
 * A row the target refuses (SQLSTATE class 23: unique, check, not-null, foreign
 * key; class 22: bad data) is a conflict of its unit, reported, not a failure of
 * the whole run.
 */
async function merging(
  spec: Spec,
  counters: Counters,
  merge: () => Promise<void>,
) {
  try {
    await merge();
  } catch (error) {
    const { code, constraint } = (error ?? {}) as {
      code?: unknown;
      constraint?: unknown;
    };
    // Class 23 (constraints) and 22 (data: a value out of range or of the wrong
    // type, which SQLite never enforced) are faults of the row, not of the run.
    if (typeof code === "string" && /^2[23]/.test(code)) {
      counters.conflicts++;
      throw new ConflictError(
        `rejected by the target (${typeof constraint === "string" ? constraint : code})`,
      );
    }
    throw error;
  }
}
class Rollback extends Error {}
class Orphan extends Error {}

// Media types are case-insensitive, as in the service; references use lowercase.
const DATA_URL =
  /^data:(image\/[A-Za-z0-9.+-]{1,40});base64,([A-Za-z0-9+/]*={0,2})$/;
const RAW_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const sha256 = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
// PostgreSQL text cannot hold U+0000; the database layer stores U+FFFD instead.
const storable = (value: unknown) =>
  typeof value === "string" && value.includes("\u0000")
    ? value.replaceAll("\u0000", "�")
    : value;
const normalize = (value: unknown) => {
  // Integers are read as BigInt so none is silently rounded; beyond 2^53 they
  // go as text, for PostgreSQL to accept (int8) or refuse (reported).
  if (typeof value === "bigint")
    return value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  return storable(value) ?? null;
};
const rowHash = (row: Row, columns: string[]) =>
  sha256(JSON.stringify(columns.map((column) => normalize(row[column]))));

function sniff(bytes: Uint8Array): string | undefined {
  const head = Buffer.from(bytes.subarray(0, 12));
  if (head.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
    return "image/png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff)
    return "image/jpeg";
  if (
    head.toString("latin1", 0, 4) === "RIFF" &&
    head.toString("latin1", 8, 12) === "WEBP"
  )
    return "image/webp";
  if (head.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  return undefined;
}

function decodeBase64(text: string) {
  // Earlier history need not be canonical base64 (the service accepts it too);
  // the bytes are what is stored and hashed.
  if (!RAW_BASE64.test(text) || text.replace(/=+$/, "").length % 4 === 1)
    return undefined;
  const bytes = Buffer.from(text, "base64");
  return bytes.length ? bytes : undefined;
}

class Undecodable extends Error {}
/** A value the service could not read back (an integer beyond 2^53). */
class InvalidValue extends Undecodable {}

/** A reference as the service would read it; malformed ones are reported. */
function checkedRef(value: string): string {
  let ref: string | undefined;
  try {
    ref = imageRefOf(value);
  } catch {
    // Thrown below.
  }
  if (!ref) throw new Undecodable("malformed image reference");
  return ref;
}

/**
 * JSON whose integers beyond 2^53 survive a rewrite exactly: only image fields
 * change, never tool arguments or provider metadata.
 */
function parseJson(text: string): unknown {
  const raw = (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON;
  try {
    return JSON.parse(text, (_key, value, context?: { source?: string }) =>
      typeof value === "number" &&
      !Number.isSafeInteger(value) &&
      context?.source &&
      /^-?\d+$/.test(context.source)
        ? raw(context.source)
        : value,
    );
  } catch {
    throw new Undecodable("unreadable JSON");
  }
}

const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Undecodable("unexpected JSON shape");
  return value as Record<string, unknown>;
};
const list = (value: unknown): Record<string, unknown>[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Undecodable("unexpected JSON shape");
  return value.map(record);
};

/** Image references and uploads of one run. */
class Images {
  stored = 0;
  /** Distinct shared-original references of committed conversations. */
  readonly shared = new Set<string>();
  /** Distinct objects uploaded for conversations that were then not imported. */
  readonly unreferenced = new Set<string>();
  /** Objects of skipped (unchanged) conversations, read back to confirm they exist. */
  readonly checked = new Map<string, Set<string>>();
  /** Objects a conversation refers to, collected while computing references only. */
  seen: { owner: string; hash: string }[] = [];
  /** Uploads of the conversation being converted, counted once it commits. */
  private pending: { owner: string; hash: string }[] = [];
  private pendingShared = new Set<string>();
  private pendingRequired: { owner: string; hash: string }[] = [];
  /** Source `blob:` references of committed conversations, to read back. */
  readonly required = new Map<string, Set<string>>();

  /** A shared original reference, counted once its conversation commits. */
  original(value: string) {
    const ref = checkedRef(value);
    this.pendingShared.add(ref);
    return ref;
  }
  /** owner → sha256s written or referenced in this run, to verify afterwards. */
  readonly written = new Map<string, Set<string>>();
  constructor(
    private readonly store: ObjectStore,
    private readonly dryRun: boolean,
  ) {}

  /**
   * A stored reference for an image slot value; references pass through. With
   * `write` false only the reference is computed (reconciliation).
   */
  /** Off while checking whether a conversation needs its images uploaded at all. */
  writing = true;
  async ref(
    owner: string,
    value: unknown,
    write = this.writing,
  ): Promise<unknown> {
    if (value === null || value === undefined) return null;
    if (typeof value !== "string") throw new Undecodable("not text");
    if (value.startsWith("original:")) return this.original(value);
    if (value.startsWith("blob:")) {
      // No SQLite release wrote these: the object must already exist.
      const ref = checkedRef(value);
      const hash = ref.slice(ref.lastIndexOf(":") + 1);
      if (write) this.pendingRequired.push({ owner, hash });
      else this.seen.push({ owner, hash });
      return ref;
    }
    const match = DATA_URL.exec(value);
    if (match) return this.put(owner, match[1].toLowerCase(), match[2], write);
    // Image content stored without a data URL prefix.
    if (RAW_BASE64.test(value)) return this.put(owner, undefined, value, write);
    throw new Undecodable("not an image data URL");
  }

  /** Base64 content of a known type (SDK image blocks), returned as a reference. */
  async put(
    owner: string,
    mimeType: string | undefined,
    base64: string,
    write = this.writing,
  ) {
    const bytes = decodeBase64(base64);
    if (!bytes) throw new Undecodable("invalid base64");
    // Only a lowercase image type the service accepts in a reference; else sniff.
    const declared = mimeType?.toLowerCase();
    const type =
      declared && /^image\/[a-z0-9.+-]{1,40}$/.test(declared)
        ? declared
        : sniff(bytes);
    if (!type) throw new Undecodable("unrecognized image content");
    const hash = sha256(bytes);
    if (!write) {
      this.seen.push({ owner, hash });
      return blobReference(type, hash);
    }
    if (!this.dryRun) await this.store.put(blobKey(owner, hash), bytes, type);
    this.pending.push({ owner, hash });
    return blobReference(type, hash);
  }

  /**
   * The unit committed: its uploads count and are read back later. A conversation
   * imported unchanged with its objects present uploaded nothing.
   */
  commit() {
    for (const { owner, hash } of this.pending) {
      let set = this.written.get(owner);
      if (!set) this.written.set(owner, (set = new Set()));
      set.add(hash);
    }
    for (const ref of this.pendingShared) this.shared.add(ref);
    for (const { owner, hash } of this.pendingRequired) {
      let set = this.required.get(owner);
      if (!set) this.required.set(owner, (set = new Set()));
      set.add(hash);
    }
    this.pending = [];
    this.pendingShared = new Set();
    this.pendingRequired = [];
  }

  /**
   * Whether every object in `seen` is in the store with its bytes: a conversation
   * imported unchanged before may skip its uploads only then (the store may have
   * changed since, e.g. another bucket or prefix).
   */
  async present() {
    for (const { owner, hash } of this.seen) {
      if (this.checked.get(owner)?.has(hash)) continue;
      const bytes = await this.store.get(blobKey(owner, hash));
      if (!bytes || sha256(bytes) !== hash) return false;
      let set = this.checked.get(owner);
      if (!set) this.checked.set(owner, (set = new Set()));
      set.add(hash);
    }
    return true;
  }

  /** The unit was not imported; objects already uploaded stay, unreferenced. */
  discard() {
    if (!this.dryRun)
      for (const { owner, hash } of this.pending)
        this.unreferenced.add(`${owner}/${hash}`);
    this.pending = [];
    this.pendingShared = new Set();
    this.pendingRequired = [];
  }
}

/** Rewrite the image slots of a source row into references (or fail as undecodable). */
async function convertRow(
  spec: Spec,
  row: Row,
  owner: string,
  images: Images,
): Promise<Row> {
  const out: Row = {};
  for (const column of spec.columns) {
    const value = column in row ? row[column] : spec.defaults?.[column];
    // PostgreSQL would store it in int8, but the service reads int8 only up to
    // 2^53: refuse it here rather than write a row nobody can load.
    if (
      typeof value === "bigint" &&
      (value > BigInt(Number.MAX_SAFE_INTEGER) ||
        value < BigInt(Number.MIN_SAFE_INTEGER))
    )
      throw new InvalidValue(`${column} beyond 2^53`);
    out[column] = normalize(value);
  }
  await convertImages(spec, out, owner, images);
  return out;
}

async function convertImages(
  spec: Spec,
  out: Row,
  owner: string,
  images: Images,
) {
  switch (spec.table) {
    case "agent_messages":
    case "agent_question_assets":
      out.image = await images.ref(owner, out.image);
      break;
    case "agent_executions": {
      const request = record(parseJson(String(out.request)));
      for (const message of list(request.messages))
        if (message.image)
          message.image = await images.ref(owner, message.image);
      out.request = JSON.stringify(request);
      break;
    }
    case "agent_question_drafts": {
      const state = record(parseJson(String(out.state)));
      for (const asset of list(state.assets))
        if (asset.image) asset.image = await images.ref(owner, asset.image);
      out.state = JSON.stringify(state);
      break;
    }
    case "agent_durable_commits":
      out.writes = await convertJournal(String(out.writes), owner, images);
      break;
    case "agent_question_jobs": {
      if (out.result === null) break;
      const result = record(parseJson(String(out.result)));
      for (const item of [...list(result.sources), ...list(result.assets)])
        if (item.image) item.image = await images.ref(owner, item.image);
      out.result = JSON.stringify(result);
      break;
    }
  }
}

/** Re-encode a journal with its inline image blocks stored by reference. */
async function convertJournal(text: string, owner: string, images: Images) {
  const parsed = parseJson(text) as {
    writes?: unknown;
    refs?: unknown;
    originalIds?: unknown;
  } | null;
  const writes = Array.isArray(parsed) ? parsed : parsed?.writes;
  if (!Array.isArray(writes)) throw new Undecodable("unsupported journal");
  const refs = new Set<string>(
    (Array.isArray(parsed?.refs)
      ? parsed.refs.map(String)
      : Array.isArray(parsed?.originalIds)
        ? parsed.originalIds.map((id: unknown) => `original:${String(id)}`)
        : []
    ).map((ref) =>
      ref.startsWith("original:") ? images.original(ref) : checkedRef(ref),
    ),
  );
  const blocks: { mimeType: string; data: string }[] = [];
  JSON.stringify(writes, (_key, value) => {
    if (value?.type === "image" && typeof value.data === "string")
      blocks.push(value);
    return value;
  });
  for (const block of blocks) {
    if (block.data.startsWith("original:") || block.data.startsWith("blob:")) {
      refs.add(String(await images.ref(owner, block.data)));
      continue;
    }
    block.data = await images.put(owner, block.mimeType, block.data);
    refs.add(block.data);
  }
  if (!refs.size) return JSON.stringify(writes);
  const all = [...refs];
  return all.every((ref) => ref.startsWith("original:"))
    ? JSON.stringify({
        version: 1,
        originalIds: all.map((ref) => ref.slice("original:".length)),
        writes,
      })
    : JSON.stringify({ version: 2, refs: all, writes });
}

interface Counters {
  inserted: number;
  identical: number;
  updated: number;
  /** Imported before, since deleted in the source, unchanged in the target. */
  deleted: number;
  keptTarget: number;
  conflicts: number;
}

/** Merge one converted row; throws ConflictError when both sides changed it. */
async function mergeRow(
  tx: Queryable,
  source: string,
  spec: Spec,
  sourceKey: string,
  row: Row,
  counters: Counters,
): Promise<void> {
  const hash = rowHash(row, spec.columns);
  // Log IDs can be reused once old rows are pruned: an appended row is known by
  // its source ID and content together.
  if (spec.merge === "append") sourceKey = `${sourceKey}@${hash}`;
  const ledger = await tx.one<{ row_hash: string; target_key: string | null }>(
    "SELECT row_hash,target_key FROM agent_import_ledger WHERE source=$1 AND table_name=$2 AND row_key=$3",
    [source, spec.table, sourceKey],
  );
  const record = (targetKey: string | null = null) =>
    tx.run(
      `INSERT INTO agent_import_ledger(source,table_name,row_key,row_hash,target_key,imported_at)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(source,table_name,row_key)
      DO UPDATE SET row_hash=excluded.row_hash,target_key=COALESCE(excluded.target_key,agent_import_ledger.target_key),imported_at=excluded.imported_at`,
      [source, spec.table, sourceKey, hash, targetKey, Date.now()],
    );
  const names = spec.columns.join(",");
  const values = spec.columns.map((column) => row[column]);
  const placeholders = spec.columns
    .map((_, index) => `$${index + 1}`)
    .join(",");
  if (spec.merge === "append") {
    // Log rows get new identities in the target; the ledger maps them.
    if (ledger) {
      counters.identical++;
      return;
    }
    const inserted = await tx.one<{ id: number }>(
      `INSERT INTO ${spec.table}(${names}) VALUES(${placeholders}) RETURNING id`,
      values,
    );
    await record(String(inserted!.id));
    counters.inserted++;
    return;
  }
  const where = spec.key
    .map((column, index) => `${column}=$${index + 1}`)
    .join(" AND ");
  const keyValues = spec.key.map((column) => row[column]);
  const target = await tx.one<Row>(
    `SELECT ${names} FROM ${spec.table} WHERE ${where}`,
    keyValues,
  );
  if (!target) {
    if (ledger && (ledger.row_hash === hash || spec === CONVERSATION)) {
      // Imported before and removed since: by the service (e.g. a finished draft),
      // or a conversation an operator deleted, which stays deleted.
      counters.keptTarget++;
      return;
    }
    if (ledger) {
      counters.conflicts++;
      throw new ConflictError("removed in target, changed in source");
    }
    await tx.run(
      `INSERT INTO ${spec.table}(${names}) VALUES(${placeholders})`,
      values,
    );
    await record();
    counters.inserted++;
    return;
  }
  const targetHash = rowHash(target, spec.columns);
  if (targetHash === hash) {
    await record();
    counters.identical++;
    return;
  }
  if (spec.merge === "target") {
    counters.keptTarget++;
    return;
  }
  const assignments = spec.columns
    .filter((column) => !spec.key.includes(column))
    .map((column) => `${column}=$${spec.columns.indexOf(column) + 1}`);
  const keyWhere = spec.key
    .map((column) => `${column}=$${spec.columns.indexOf(column) + 1}`)
    .join(" AND ");
  if (spec.merge === "max") {
    if (Number(target.revision) >= Number(row.revision)) {
      // The service has moved past the source: nothing to raise.
      counters.keptTarget++;
      return;
    }
    await tx.run(
      `UPDATE ${spec.table} SET revision=GREATEST(revision,$2) WHERE ${keyWhere}`,
      values,
    );
    await record();
    counters.updated++;
    return;
  }
  if (ledger?.row_hash === targetHash) {
    // Unchanged in the target since its import: the source's newer state applies.
    await tx.run(
      `UPDATE ${spec.table} SET ${assignments.join(",")} WHERE ${keyWhere}`,
      values,
    );
    await record();
    counters.updated++;
    return;
  }
  if (ledger?.row_hash === hash) {
    counters.keptTarget++;
    return;
  }
  counters.conflicts++;
  throw new ConflictError(
    ledger ? "changed on both sides" : "different row with the same identity",
  );
}

/** SHA-256 of a file of any size (snapshots can exceed what one Buffer holds). */
async function fileSha256(path: string) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function snapshot(path: string, directory: string, index: number) {
  // A backup reads a consistent state, including transactions committed to the WAL.
  const copy = join(directory, `${index}.sqlite`);
  // A WAL-mode file needs a writable -shm beside it. In a read-only directory (a
  // backup mounted :ro), or beside a read-only -shm an earlier reader left, SQLite
  // either cannot open it or opens it and then restarts the backup forever. The
  // service is stopped, so the file and its WAL are copied together and opened from
  // the private copy.
  const local = () => {
    const file = join(directory, `${index}.source.sqlite`);
    copyFileSync(path, file);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${file}-wal`);
    return new DatabaseSync(file, { readOnly: true });
  };
  let source: DatabaseSync;
  const inPlace =
    writable(dirname(path)) &&
    [`${path}-shm`, `${path}-wal`].every(
      (file) => !existsSync(file) || writable(file),
    );
  if (!inPlace) source = local();
  else
    try {
      source = new DatabaseSync(path, { readOnly: true });
      try {
        // Opening is lazy; the first read is what fails.
        source.prepare("SELECT count(*) FROM sqlite_master").get();
      } catch (error) {
        source.close();
        throw error;
      }
    } catch {
      source = local();
    }
  try {
    await backup(source, copy);
    return copy;
  } finally {
    source.close();
  }
}

function writable(path: string) {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Rows are read per conversation; legacy tables do not all index that column. The
 * snapshot is a private copy (already hashed), so it can take the indexes.
 */
function indexByConversation(copy: string) {
  const db = new DatabaseSync(copy);
  try {
    for (const spec of CHILDREN) {
      const columns = (
        db.prepare(`PRAGMA table_info("${spec.table}")`).all() as {
          name: string;
        }[]
      ).map((column) => column.name);
      if (columns.includes(spec.conversation!))
        db.exec(
          `CREATE INDEX IF NOT EXISTS "import_${spec.table}" ON "${spec.table}"("${spec.conversation}")`,
        );
    }
  } finally {
    db.close();
  }
}

/** Remove a row this source imported and has since deleted, with its ledger entry. */
async function removeImported(
  tx: Queryable,
  source: string,
  spec: Spec,
  key: string,
  row: Row,
) {
  const where = spec.key
    .map((column, index) => `${column}=$${index + 1}`)
    .join(" AND ");
  await tx.run(
    `DELETE FROM ${spec.table} WHERE ${where}`,
    spec.key.map((column) => row[column]),
  );
  await tx.run(
    "DELETE FROM agent_import_ledger WHERE source=$1 AND table_name=$2 AND row_key=$3",
    [source, spec.table, key],
  );
}

type Converted = { spec: Spec; key: string; row: Row };

/** Whether every row is recorded in the ledger with exactly this content. */
async function importedUnchanged(
  q: Queryable,
  source: string,
  rows: Converted[],
) {
  const ledger = new Map(
    (
      await q.query<{ table_name: string; row_key: string; row_hash: string }>(
        "SELECT table_name,row_key,row_hash FROM agent_import_ledger WHERE source=$1 AND table_name = ANY($2) AND row_key = ANY($3)",
        [
          source,
          [...new Set(rows.map((row) => row.spec.table))],
          [...new Set(rows.map((row) => row.key))],
        ],
      )
    ).map((row) => [`${row.table_name}\n${row.row_key}`, row.row_hash]),
  );
  return rows.every(
    ({ spec, key, row }) =>
      ledger.get(`${spec.table}\n${key}`) === rowHash(row, spec.columns),
  );
}

const keyOf = (spec: Spec, row: Row) =>
  spec.merge === "append"
    ? String(row.id)
    : spec.key.map((column) => String(row[column])).join("/");

export async function importSqlite(
  options: ImportOptions,
): Promise<ImportReport> {
  const { db, store, dryRun = false } = options;
  const log = options.log ?? (() => {});
  const startedAt = new Date().toISOString();
  const images = new Images(store, dryRun);
  const discrepancies: Discrepancy[] = [];
  const report: ImportReport = {
    version: 1,
    dryRun,
    startedAt,
    finishedAt: "",
    ok: false,
    sources: [],
    images: { stored: 0, sharedOriginals: 0, verified: 0, unreferenced: 0 },
    reconciliation: { missingConversations: 0, mismatchedConversations: 0 },
    discrepancies,
    warnings: [],
  };
  // Conversations whose rows reached the target in this run, for reconciliation.
  const imported: { source: DatabaseSync; id: string; label: string }[] = [];
  const opened: DatabaseSync[] = [];
  const directory = mkdtempSync(join(tmpdir(), "ai-tutor-import-"));
  // One unit of work: a conversation with everything under it, or one other row. A
  // dry run makes each a savepoint of one transaction that is rolled back at the end,
  // so later units still see earlier ones (e.g. a memory and its conversation).
  let unit = (fn: (tx: Queryable) => Promise<void>) => db.transaction(fn);
  // Snapshots and their hashes are taken first: a dry run's single transaction
  // must not sit idle while a large file is copied.
  const snapshots: {
    label: string;
    copy: string;
    sha256: string;
    sourceSha256: string;
  }[] = [];
  // Reads within the current unit's transaction (the dry run's single one).
  let reader: Queryable = db;
  // Memories, counters and logs of every source run after all conversations, which
  // they may reference across sources.
  const later: (() => Promise<void>)[] = [];
  const importAll = async () => {
    for (const {
      label,
      copy,
      sha256: snapshotSha256,
      sourceSha256,
    } of snapshots) {
      const source = new DatabaseSync(copy, {
        readOnly: true,
        readBigInts: true,
      });
      opened.push(source);
      const tables = (
        source
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all() as { name: string }[]
      ).map((row) => row.name);
      const count = (table: string) =>
        Number(
          (
            source.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as {
              n: number;
            }
          ).n,
        );
      const counters = new Map<string, Counters>();
      const tableReports: TableReport[] = tables.map((table) => {
        // A child table must be placeable by conversation; an older shape is not.
        const child = CHILDREN.find((spec) => spec.table === table);
        const placeable =
          !child ||
          (
            source.prepare(`PRAGMA table_info("${table}")`).all() as {
              name: string;
            }[]
          ).some((column) => column.name === child.conversation);
        if (MIGRATED.has(table) && !placeable) {
          discrepancies.push({
            source: label,
            kind: "unknown-table",
            table,
            detail: "table without its conversation column",
          });
          return { table, status: "unknown" as const, rows: count(table) };
        }
        if (MIGRATED.has(table)) {
          const counter = {
            inserted: 0,
            identical: 0,
            updated: 0,
            keptTarget: 0,
            conflicts: 0,
            deleted: 0,
          };
          counters.set(table, counter);
          return {
            table,
            status: "migrated" as const,
            rows: count(table),
            ...counter,
          };
        }
        const agentLike = /^(agent|llm)_/.test(table) && !RETIRED.has(table);
        if (agentLike)
          discrepancies.push({
            source: label,
            kind: "unknown-table",
            table,
            detail: "table of the agent schema this release does not know",
          });
        // Accounts (auth_*), retired learning modules and retired agent tables are
        // archived with the source file, never imported.
        return {
          table,
          status: agentLike ? ("unknown" as const) : ("archived" as const),
          rows: count(table),
        };
      });
      const has = (table: string) => counters.has(table);
      const rows = (spec: Spec, where = "", params: unknown[] = []) =>
        has(spec.table)
          ? (source
              .prepare(
                `SELECT rowid AS __rowid, * FROM "${spec.table}" ${where} ${spec.order ? `ORDER BY ${spec.order}` : ""}`,
              )
              .all(...(params as never[])) as Row[])
          : [];
      const conversations = rows(CONVERSATION, "", []);
      const ids = new Set(conversations.map((row) => String(row.id)));
      // Rows that belong to no conversation of this source cannot be placed.
      for (const spec of CHILDREN) {
        if (!has(spec.table)) continue;
        // Key columns only: these tables hold the inline images.
        const columns = [
          ...new Set([
            ...spec.key,
            ...(spec.merge === "append" ? ["id"] : []),
            spec.conversation!,
          ]),
        ]
          .map((column) => `"${column}"`)
          .join(",");
        const keys = source
          .prepare(`SELECT ${columns} FROM "${spec.table}"`)
          .all() as Row[];
        for (const row of keys.filter(
          (row) => !ids.has(String(row[spec.conversation!])),
        ))
          discrepancies.push({
            source: label,
            kind: "orphan",
            table: spec.table,
            key: keyOf(spec, row),
            detail: "conversation missing in source",
          });
      }
      const summary = {
        source: conversations.length,
        committed: 0,
        unchanged: 0,
        conflicted: 0,
      };
      for (const conversation of conversations) {
        const id = String(conversation.id);
        const owner = String(conversation.owner_id);
        // Added once the conversation is imported.
        const warnings: Discrepancy[] = [];
        const convertAll = async () => {
          const converted: Converted[] = [
            {
              spec: CONVERSATION,
              key: id,
              row: await convertRow(CONVERSATION, conversation, owner, images),
            },
          ];
          for (const spec of CHILDREN)
            for (const row of rows(spec, `WHERE "${spec.conversation}"=?`, [
              id,
            ])) {
              // Images are stored in the space of the row's own owner, which the
              // service reads it with; a row owned by someone else is reported.
              const rowOwner =
                row.owner_id === undefined || row.owner_id === null
                  ? owner
                  : String(row.owner_id);
              if (rowOwner !== owner && !images.writing)
                warnings.push({
                  source: label,
                  kind: "owner-mismatch",
                  table: spec.table,
                  key: `${id}:${keyOf(spec, row)}`,
                  detail: "row owner differs from its conversation's owner",
                });
              converted.push({
                spec,
                key: keyOf(spec, row),
                row: await convertRow(spec, row, rowOwner, images),
              });
            }
          return converted;
        };
        // Imported before and deleted in the target since, by an operator or by the
        // student clearing it in the new service: it stays deleted, whatever the
        // source did meanwhile, and nothing of it is read or uploaded again.
        const target = await reader.one<{ deleted_at: number | null }>(
          "SELECT deleted_at FROM agent_conversations WHERE id=$1",
          [id],
        );
        if (
          (!target || target.deleted_at !== null) &&
          (await reader.one(
            "SELECT 1 FROM agent_import_ledger WHERE source=$1 AND table_name=$2 AND row_key=$3",
            [label, CONVERSATION.table, id],
          ))
        ) {
          summary.unchanged++;
          counters.get(CONVERSATION.table)!.keptTarget++;
          log(`${label}: conversation ${id} deleted in target, kept deleted`);
          continue;
        }
        let converted: Converted[];
        try {
          // References first, without uploading: a conversation imported before
          // exactly as it is now has its objects stored already.
          images.writing = false;
          images.seen = [];
          converted = await convertAll();
          images.writing = true;
          if (
            !(await importedUnchanged(reader, label, converted)) ||
            !(await images.present())
          )
            converted = await convertAll();
        } catch (error) {
          images.writing = true;
          if (!(error instanceof Undecodable)) throw error;
          images.discard();
          summary.conflicted++;
          discrepancies.push({
            source: label,
            kind:
              error instanceof InvalidValue
                ? "invalid-value"
                : "undecodable-image",
            table: CONVERSATION.table,
            key: id,
            detail: error.message,
          });
          continue;
        }
        const before = new Map(
          [...counters].map(([table, counter]) => [table, { ...counter }]),
        );
        let changed = false;
        let removed = false;
        try {
          await unit(async (tx) => {
            for (const { spec, key, row } of converted) {
              const counter = counters.get(spec.table)!;
              const untouched = counter.inserted + counter.updated;
              try {
                await merging(spec, counter, () =>
                  mergeRow(tx, label, spec, key, row, counter),
                );
              } catch (error) {
                if (error instanceof ConflictError)
                  throw Object.assign(error, { table: spec.table, key });
                throw error;
              }
              if (counter.inserted + counter.updated !== untouched)
                changed = true;
              // Deleted from the target since its import (the target's state is
              // kept): its rows have nowhere to go.
              if (
                spec === CONVERSATION &&
                !(await tx.one(
                  "SELECT 1 FROM agent_conversations WHERE id=$1",
                  [id],
                ))
              ) {
                removed = true;
                return;
              }
            }
            // Rows this source imported before and has deleted since (e.g. the old
            // release dropping a finished draft during a rollback) are deleted in
            // the target too, unless the target changed them: then a conflict.
            for (const spec of [...CHILDREN].reverse()) {
              const counter = counters.get(spec.table);
              if (!counter) continue;
              const present = new Set(
                converted
                  .filter((item) => item.spec === spec)
                  .map((item) => item.key),
              );
              for (const target of await tx.query<Row>(
                `SELECT ${spec.columns.join(",")} FROM ${spec.table} WHERE ${spec.conversation}=$1`,
                [id],
              )) {
                const key = keyOf(spec, target);
                if (present.has(key)) continue;
                const ledger = await tx.one<{ row_hash: string }>(
                  "SELECT row_hash FROM agent_import_ledger WHERE source=$1 AND table_name=$2 AND row_key=$3",
                  [label, spec.table, key],
                );
                if (!ledger) continue;
                if (ledger.row_hash !== rowHash(target, spec.columns)) {
                  counter.conflicts++;
                  throw Object.assign(
                    new ConflictError("deleted in source, changed in target"),
                    { table: spec.table, key },
                  );
                }
                await merging(spec, counter, () =>
                  removeImported(tx, label, spec, key, target),
                );
                counter.deleted++;
                changed = true;
              }
            }
          });
        } catch (error) {
          if (error instanceof ConflictError) {
            images.discard();
            // Nothing of this conversation was written; restore the counts.
            for (const [table, counter] of counters)
              Object.assign(counter, before.get(table), {
                conflicts: counter.conflicts,
              });
            summary.conflicted++;
            const where = error as ConflictError & {
              table: string;
              key: string;
            };
            discrepancies.push({
              source: label,
              kind: "conflict",
              table: where.table,
              key: `${id}:${where.key}`,
              detail: error.message,
            });
            continue;
          }
          throw error;
        }
        if (removed) {
          images.discard();
          summary.unchanged++;
          log(`${label}: conversation ${id} removed in target, kept removed`);
          continue;
        }
        images.commit();
        report.warnings.push(...warnings);
        if (changed) summary.committed++;
        else summary.unchanged++;
        imported.push({ source, id, label });
        log(
          `${label}: conversation ${id} ${changed ? "imported" : "unchanged"}`,
        );
      }
      later.push(async () => {
        for (const spec of OTHERS) {
          const counter = counters.get(spec.table);
          if (!counter) continue;
          const mergeOne = async (tx: Queryable, key: string, row: Row) => {
            if (
              spec.table === "agent_memories" &&
              row.source_conversation_id !== null &&
              !(await tx.one("SELECT 1 FROM agent_conversations WHERE id=$1", [
                row.source_conversation_id,
              ]))
            ) {
              // Its conversation was imported and deleted in the target since
              // (its memories went with it): kept as the target has it.
              if (
                await tx.one(
                  "SELECT 1 FROM agent_import_ledger WHERE table_name=$1 AND row_key=$2",
                  [CONVERSATION.table, row.source_conversation_id],
                )
              ) {
                counter.keptTarget++;
                return;
              }
              throw new Orphan();
            }
            await merging(spec, counter, () =>
              mergeRow(tx, label, spec, key, row, counter),
            );
          };
          const report1 = (error: unknown, key: string) => {
            if (error instanceof Orphan)
              discrepancies.push({
                source: label,
                kind: "orphan",
                table: spec.table,
                key,
                detail: "source conversation not in target",
              });
            else if (error instanceof ConflictError)
              discrepancies.push({
                source: label,
                kind: "conflict",
                table: spec.table,
                key,
                detail: error.message,
              });
            else throw error;
          };
          // Logs can be long: rows are streamed and committed in batches; a batch
          // that meets an orphan or conflict is redone row by row to report it.
          const flush = async (batch: { key: string; row: Row }[]) => {
            const before = { ...counter };
            try {
              await unit(async (tx) => {
                for (const { key, row } of batch) await mergeOne(tx, key, row);
              });
            } catch (error) {
              if (!(error instanceof Orphan || error instanceof ConflictError))
                throw error;
              Object.assign(counter, before);
              for (const { key, row } of batch)
                await unit((tx) => mergeOne(tx, key, row)).catch((rowError) =>
                  report1(rowError, key),
                );
            }
          };
          let batch: { key: string; row: Row }[] = [];
          for (const raw of source
            .prepare(
              `SELECT rowid AS __rowid, * FROM "${spec.table}" ${spec.order ? `ORDER BY ${spec.order}` : ""}`,
            )
            .iterate() as Iterable<Row>) {
            const key = keyOf(spec, raw);
            let row: Row;
            try {
              row = await convertRow(spec, raw, "", images);
            } catch (error) {
              if (!(error instanceof InvalidValue)) throw error;
              discrepancies.push({
                source: label,
                kind: "invalid-value",
                table: spec.table,
                key,
                detail: error.message,
              });
              continue;
            }
            batch.push({ key, row });
            if (batch.length === 500) {
              await flush(batch);
              batch = [];
            }
          }
          if (batch.length) await flush(batch);
        }
        for (const table of tableReports)
          Object.assign(table, counters.get(table.table));
        report.sources.push({
          label,
          sourceSha256,
          snapshotSha256,
          tables: tableReports,
          conversations: summary,
        });
      });
    }
    for (const step of later) await step();
  };
  const countTargets = async (q: Queryable) => {
    for (const source of report.sources)
      for (const table of source.tables.filter((t) => t.status === "migrated"))
        table.targetRows = Number(
          (await q.one<{ n: number }>(
            `SELECT count(*)::int AS n FROM ${table.table}`,
          ))!.n,
        );
  };
  try {
    for (const [index, { label, path }] of options.sources.entries()) {
      const copy = await snapshot(path, directory, index);
      snapshots.push({
        label,
        copy,
        sha256: await fileSha256(copy),
        sourceSha256: await fileSha256(path),
      });
      indexByConversation(copy);
    }
    if (dryRun)
      await db
        .transaction(async (outer) => {
          unit = async (fn) => {
            await outer.run("SAVEPOINT unit");
            try {
              await fn(outer);
              await outer.run("RELEASE SAVEPOINT unit");
            } catch (error) {
              await outer.run("ROLLBACK TO SAVEPOINT unit");
              await outer.run("RELEASE SAVEPOINT unit");
              throw error;
            }
          };
          // The idle limit guards the service, not this one long rehearsal.
          await outer.run("SET LOCAL idle_in_transaction_session_timeout = 0");
          reader = outer;
          await importAll();
          // Counts and comparisons as the run left them, before the rollback.
          await countTargets(outer);
          await reconcile(outer, imported, images, report);
          throw new Rollback();
        })
        .catch((error) => {
          if (!(error instanceof Rollback)) throw error;
        });
    else await importAll();
    if (!dryRun) {
      await reconcile(db, imported, images, report);
      // Every image written in this run reads back with the bytes of its address.
      for (const [owner, hashes] of images.written)
        for (const hash of hashes) {
          const bytes = await store.get(blobKey(owner, hash));
          if (bytes && sha256(bytes) === hash) report.images.verified++;
          else
            discrepancies.push({
              source: "",
              kind: "verification",
              key: hash,
              detail: bytes
                ? "object bytes do not match their hash"
                : "object missing",
            });
        }
    }
    // Source blob references point at objects that must exist already.
    for (const [owner, hashes] of images.required)
      for (const hash of hashes) {
        if (
          images.written.get(owner)?.has(hash) ||
          images.checked.get(owner)?.has(hash)
        )
          continue;
        const bytes = await store.get(blobKey(owner, hash));
        if (bytes && sha256(bytes) === hash) {
          let set = images.checked.get(owner);
          if (!set) images.checked.set(owner, (set = new Set()));
          set.add(hash);
        } else
          discrepancies.push({
            source: "",
            kind: "verification",
            key: hash,
            detail: "source blob reference without its object",
          });
      }
    // Objects of unchanged conversations were read back before skipping them.
    for (const [owner, hashes] of images.checked)
      for (const hash of hashes)
        if (!images.written.get(owner)?.has(hash)) report.images.verified++;
    if (!dryRun) await countTargets(db);
    // Distinct objects, comparable with `verified`.
    report.images.stored = [...images.written.values()].reduce(
      (sum, hashes) => sum + hashes.size,
      0,
    );
    report.images.sharedOriginals = images.shared.size;
    report.images.unreferenced = images.unreferenced.size;
    report.ok = discrepancies.length === 0;
    report.finishedAt = new Date().toISOString();
    return report;
  } finally {
    for (const source of opened) source.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Compare each imported conversation's message sequence between source and target. */
async function reconcile(
  db: Queryable,
  imported: { source: DatabaseSync; id: string; label: string }[],
  images: Images,
  report: ImportReport,
) {
  for (const { source, id, label } of imported) {
    const target = await db.query<Row>(
      "SELECT position,role,content,image FROM agent_messages WHERE conversation_id=$1 ORDER BY position",
      [id],
    );
    if (
      !(await db.one("SELECT 1 FROM agent_conversations WHERE id=$1", [id]))
    ) {
      report.reconciliation.missingConversations++;
      report.discrepancies.push({
        source: label,
        kind: "verification",
        table: CONVERSATION.table,
        key: id,
        detail: "conversation missing in target",
      });
      continue;
    }
    const owner = String(
      (
        source
          .prepare("SELECT owner_id FROM agent_conversations WHERE id=?")
          .get(id) as Row
      ).owner_id,
    );
    const messages = source
      .prepare(
        "SELECT position,role,content,image FROM agent_messages WHERE conversation_id=? ORDER BY position",
      )
      .all(id) as Row[];
    // The target may hold later turns (made after a cutover); the source's must lead it.
    const fingerprint = async (row: Row, convert: boolean) =>
      JSON.stringify([
        Number(row.position),
        row.role,
        sha256(String(normalize(row.content))),
        convert
          ? await images.ref(owner, row.image ?? null, false)
          : (row.image ?? null),
      ]);
    let same = messages.length <= target.length;
    for (let index = 0; same && index < messages.length; index++)
      same =
        (await fingerprint(messages[index], true)) ===
        (await fingerprint(target[index], false));
    if (!same) {
      report.reconciliation.mismatchedConversations++;
      report.discrepancies.push({
        source: label,
        kind: "verification",
        table: "agent_messages",
        key: id,
        detail: "message order, roles, text or images differ from the source",
      });
    }
  }
}
