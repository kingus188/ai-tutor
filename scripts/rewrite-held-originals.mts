import { createHash } from "node:crypto";
import {
  closeSync,
  linkSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { encodeJournal } from "../apps/server/src/modules/tutoring/durable-storage.ts";

const verifiedHold = z.object({
  studentId: z.uuid(),
  conversationId: z.uuid(),
  imageId: z.uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteLength: z.number().int().positive(),
  mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
});
const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
type Hold = z.infer<typeof verifiedHold>;

/** Only rewrite an offline copy using already-established, byte-verified chat holds. No network or account changes. */
export function rewriteHeld(db: DatabaseSync, holds: readonly unknown[]) {
  const grouped = new Map<
    string,
    { owner: string; images: Map<string, Hold> }
  >();
  const identities = new Map<string, string>();
  const contents = new Map<string, string>();
  for (const input of holds) {
    const h = verifiedHold.safeParse(input);
    if (!h.success) throw new Error("invalid hold descriptor");
    const v = h.data,
      owner = "ruoyu:student:" + hash(v.studentId.toLowerCase());
    const group = grouped.get(v.conversationId) ?? {
      owner,
      images: new Map<string, Hold>(),
    };
    const contentKey = `${owner}:${v.sha256}`;
    const identity = `${contentKey}:${v.mimeType}:${v.byteLength}`;
    if (
      group.owner !== owner ||
      (identities.get(v.imageId) ?? identity) !== identity ||
      (contents.get(contentKey) ?? v.imageId) !== v.imageId
    )
      throw new Error("conflicting holds");
    identities.set(v.imageId, identity);
    contents.set(contentKey, v.imageId);
    group.images.set(v.sha256, v);
    grouped.set(v.conversationId, group);
  }
  if (
    db
      .prepare("SELECT 1 FROM agent_executions WHERE status='running' LIMIT 1")
      .get()
  )
    throw new Error("snapshot contains a running execution");
  let matchedConversations = 0,
    changedRows = 0,
    skippedJournalEnvelopes = 0,
    unmatchedConversations = 0;
  for (const [id, group] of grouped) {
    if (
      !db
        .prepare("SELECT 1 FROM agent_conversations WHERE id=? AND owner_id=?")
        .get(id, group.owner)
    ) {
      unmatchedConversations++;
      continue;
    }
    matchedConversations++;
    const stored = (value: string) => {
      const i = value.indexOf(",");
      if (i < 0 || !value.startsWith("data:image/")) return value;
      const bytes = Buffer.from(value.slice(i + 1), "base64"),
        hold = group.images.get(hash(bytes));
      // Restored public histories must be byte-for-byte AND string-for-string equivalent.
      return hold &&
        bytes.length === hold.byteLength &&
        value === `data:${hold.mimeType};base64,${bytes.toString("base64")}`
        ? "original:" + hold.imageId
        : value;
    };
    function replace(
      table: string,
      column: string,
      convert: (value: string) => string,
    ) {
      const rows = db.prepare(
        `SELECT rowid, ${column} AS value FROM ${table} WHERE conversation_id=? AND ${column} IS NOT NULL ORDER BY rowid`,
      );
      const update = db.prepare(
        `UPDATE ${table} SET ${column}=? WHERE rowid=?`,
      );
      for (const row of rows.iterate(id)) {
        const old = String(row.value),
          next = convert(old);
        if (old !== next) {
          update.run(next, row.rowid);
          changedRows++;
        }
      }
    }
    function slots(value: string, key: "messages" | "assets") {
      const json = JSON.parse(value);
      let changed = false;
      if (!Array.isArray(json[key]))
        throw new Error("unrecognized persisted shape");
      for (const m of json[key])
        if (typeof m.image === "string") {
          const next = stored(m.image);
          if (next !== m.image) {
            m.image = next;
            changed = true;
          }
        }
      return changed ? JSON.stringify(json) : value;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      replace("agent_messages", "image", stored);
      replace("agent_executions", "request", (v) => slots(v, "messages"));
      replace("agent_question_assets", "image", stored);
      replace("agent_question_drafts", "state", (v) => slots(v, "assets"));
      if (
        db
          .prepare(
            "SELECT 1 FROM agent_durable_commits WHERE conversation_id=? AND format<>1 LIMIT 1",
          )
          .get(id)
      )
        throw new Error("unsupported journal format");
      replace("agent_durable_commits", "writes", (v) => {
        const record = JSON.parse(v);
        if (!Array.isArray(record)) {
          if (
            record?.version !== 1 ||
            !Array.isArray(record.originalIds) ||
            !Array.isArray(record.writes)
          )
            throw new Error("unsupported journal envelope");
          skippedJournalEnvelopes++;
          return v;
        }
        let used = false;
        const result = encodeJournal(record, {
          stored(image) {
            const ref = stored(image);
            if (ref !== image) used = true;
            return ref;
          },
        });
        return used ? result : v;
      });
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  return {
    matchedConversations,
    unmatchedConversations,
    changedRows,
    skippedJournalEnvelopes,
  };
}

async function writeCopy(source: string, holdsPath: string, target: string) {
  const entries = JSON.parse(readFileSync(holdsPath, "utf8"));
  if (!Array.isArray(entries) || !entries.length)
    throw new Error("missing verified chat holds");
  const tmp = mkdtempSync(join(dirname(target), ".originals-copy-")),
    file = join(tmp, "copy.sqlite");
  try {
    closeSync(openSync(file, "wx", 0o600));
    const input = new DatabaseSync(source, { readOnly: true });
    try {
      await backup(input, file);
    } finally {
      input.close();
    }
    const output = new DatabaseSync(file);
    let result;
    try {
      output.exec("PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON;");
      result = rewriteHeld(output, entries);
      if (!result.matchedConversations)
        throw new Error("no matching conversation ownership");
      if (
        output.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" ||
        output.prepare("PRAGMA foreign_key_check").get()
      )
        throw new Error("output integrity check failed");
    } finally {
      output.close();
    }
    linkSync(file, target); // Atomic publication; refuses an existing destination, even a symlink.
    return result;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv.length !== 5) {
    console.error(
      "Usage: tsx scripts/rewrite-held-originals.mts <offline-backup> <verified-holds.json> <new-output.sqlite>",
    );
    process.exitCode = 2;
  } else
    try {
      console.log(
        JSON.stringify(
          await writeCopy(process.argv[2], process.argv[3], process.argv[4]),
        ),
      );
    } catch (e) {
      console.error(
        "No output published:",
        e instanceof SyntaxError
          ? "invalid persisted JSON or hold manifest"
          : e instanceof Error
            ? e.message
            : "conversion failed",
      );
      process.exitCode = 1;
    }
}
