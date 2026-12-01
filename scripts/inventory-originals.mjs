// Offline pre-migration inventory; pass a consistent SQLite backup, not a live database file.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const pngJpegWebp = /^data:image\/(?:png|jpeg|webp);base64,/;
function decoded(payload) {
  // Buffer.from alone silently drops invalid characters and accepts truncated data.
  if (typeof payload !== "string") throw new Error("invalid inline image");
  const bytes = Buffer.from(payload, "base64");
  const canonical = bytes.toString("base64");
  if (
    !bytes.length ||
    (payload !== canonical && payload !== canonical.replace(/=+$/, ""))
  )
    throw new Error("invalid inline image");
  return bytes;
}
function fromUrl(value) {
  if (typeof value !== "string" || !pngJpegWebp.test(value))
    throw new Error("unrecognized inline image representation");
  return decoded(value.slice(value.indexOf(",") + 1));
}
function parse(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("invalid persisted JSON");
  }
}
const sources = {
  agent_messages: [
    "image",
    function* (value) {
      yield fromUrl(value);
    },
  ],
  agent_executions: [
    "request",
    function* (value) {
      for (const msg of parse(value).messages)
        if (msg.image != null) yield fromUrl(msg.image);
    },
  ],
  agent_durable_commits: [
    "writes",
    function* (value, format) {
      if (format !== 1) throw new Error("unsupported durable format");
      for (const write of parse(value)) {
        if (write.type !== "entry") continue;
        for (const msg of write.value.model ?? []) {
          if (msg.role !== "user" || !Array.isArray(msg.content)) continue;
          for (const part of msg.content)
            if (part.type === "image") yield decoded(part.data);
        }
      }
    },
  ],
  agent_question_assets: [
    "image",
    function* (value) {
      yield fromUrl(value);
    },
  ],
  agent_question_drafts: [
    "state",
    function* (value) {
      for (const asset of parse(value).assets) yield fromUrl(asset.image);
    },
  ],
};

export function inventory(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const unique = new Set();
  const originals = {
    occurrences: 0,
    decodedBytes: 0,
    uniqueStudentImages: 0,
    uniqueDecodedBytes: 0,
    softDeletedOccurrenceBytes: 0,
    unmappedOccurrences: 0,
  };
  const result = { originals, derivedOccurrenceBytes: 0, byTable: {} };
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const counts = db
      .prepare(
        `SELECT count(*) AS count, count(deleted_at) AS softDeletedCount
      FROM agent_conversations`,
      )
      .get();
    const conversations = {
      ...counts,
      decodedBytes: 0,
      softDeletedDecodedBytes: 0,
      unattributedDecodedBytes: 0,
    };
    for (const [table, [column, images]] of Object.entries(sources)) {
      const derived =
        table === "agent_question_assets" || table === "agent_question_drafts";
      const format = table === "agent_durable_commits" ? "t.format" : "NULL";
      // The identifiers above are constants. A missing table or unrecognized format is not an empty table.
      const rows =
        db.prepare(`SELECT c.id IS NOT NULL AS attributed,c.owner_id,c.deleted_at,t.${column} AS payload,${format} AS format
        FROM ${table} t LEFT JOIN agent_conversations c ON c.id=t.conversation_id WHERE t.${column} IS NOT NULL`);
      const stats = {
        occurrences: 0,
        decodedBytes: 0,
        softDeletedOccurrenceBytes: 0,
      };
      result.byTable[table] = stats;
      for (const row of rows.iterate())
        for (const bytes of images(row.payload, row.format)) {
          stats.occurrences++;
          stats.decodedBytes += bytes.length;
          if (row.attributed) conversations.decodedBytes += bytes.length;
          else conversations.unattributedDecodedBytes += bytes.length;
          if (row.deleted_at != null) {
            stats.softDeletedOccurrenceBytes += bytes.length;
            conversations.softDeletedDecodedBytes += bytes.length;
          }
          if (derived) {
            result.derivedOccurrenceBytes += bytes.length;
            continue;
          }
          if (!/^ruoyu:student:[0-9a-f]{64}$/.test(row.owner_id)) {
            originals.unmappedOccurrences++;
            continue;
          }
          originals.occurrences++;
          originals.decodedBytes += bytes.length;
          if (row.deleted_at != null)
            originals.softDeletedOccurrenceBytes += bytes.length;
          const key =
            row.owner_id +
            ":" +
            createHash("sha256").update(bytes).digest("hex");
          if (unique.has(key)) continue;
          unique.add(key);
          originals.uniqueStudentImages++;
          originals.uniqueDecodedBytes += bytes.length;
        }
    }
    return {
      ...result,
      conversations: {
        ...conversations,
        meanDecodedBytes: counts.count
          ? conversations.decodedBytes / counts.count
          : null,
        softDeletedByteFraction: conversations.decodedBytes
          ? conversations.softDeletedDecodedBytes / conversations.decodedBytes
          : null,
      },
    };
  } finally {
    db.close();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv.length !== 3) {
    console.error(
      "Usage: node scripts/inventory-originals.mjs <pre-migration-backup.sqlite>",
    );
    process.exitCode = 2;
  } else
    try {
      console.log(JSON.stringify(inventory(process.argv[2]), null, 2));
    } catch (error) {
      console.error(
        `Inventory incomplete: ${error instanceof SyntaxError ? "invalid data" : error.message}`,
      );
      process.exitCode = 1;
    }
}
