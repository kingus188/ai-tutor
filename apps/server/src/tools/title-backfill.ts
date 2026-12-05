import { createHash } from "node:crypto";
import type { ChatMessage } from "@ai-tutor/shared";
import type { FilePart, LanguageModel } from "ai";
import type { Database } from "../infra/db/database";
import { chatPhotoBytes, chatPhotoPixels } from "../infra/llm/chat-images";
import { modelImage } from "../infra/llm/model-image";
import type { ObjectStore } from "../infra/storage/object-store";
import {
  firstQuestion,
  InvalidTitle,
  titleCandidate,
} from "../modules/tutoring/conversation-title";
import { blobKey, imageRefOf } from "../modules/tutoring/shared-originals";

/**
 * Offline AI titles for the conversations the SQLite import brought over (its ledger
 * is the manifest): cleared, unfinished, photo-only and already-titled ones alike.
 * Each conversation gets one result row: generated (title written), fallback (the
 * model found no established topic; title kept) or failed (title kept, retried by the
 * next run). Only the title column changes: never timestamps, revision, order,
 * deletion or ownership.
 */

/** #52's title rule, here also given the first turn's photos. */
export const TITLE_RULE_VERSION = "title-52+photos-1";

export interface BackfillOptions {
  db: Database;
  store: ObjectStore;
  model: LanguageModel;
  modelId?: string;
  /** Model calls this run may make, so a backfill never uses up the day's quota. */
  maxCalls?: number;
  log?: (line: string) => void;
}

export interface BackfillReport {
  version: 1;
  ruleVersion: string;
  startedAt: string;
  finishedAt: string;
  /** Conversations the import recorded. */
  manifest: number;
  /** Attempted in this run. */
  attempted: number;
  counts: {
    generated: number;
    fallback: number;
    failed: number;
    pending: number;
  };
  /** Every manifest ID without a final result under this rule: failed or not yet attempted. */
  retry: {
    conversationId: string;
    status: "failed" | "pending";
    errorCode?: string;
  }[];
  /** Manifest IDs whose conversation no longer exists in the target. */
  missing: string[];
  /** True when every manifest ID has a generated or fallback result. */
  complete: boolean;
}

class TitleError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** The first turn's photos the model can see; BFF-held originals are not reachable offline. */
async function photos(
  store: ObjectStore,
  owner: string,
  images: string[],
): Promise<FilePart[]> {
  const parts: FilePart[] = [];
  const limit = Math.floor((9 * chatPhotoPixels) / Math.max(1, images.length));
  const bytesLimit = Math.floor(
    (9 * chatPhotoBytes) / Math.max(1, images.length),
  );
  for (const image of images) {
    let data: Buffer;
    let mime: string;
    let ref: { mimeType: string; sha256: string } | undefined;
    if (image.startsWith("blob:")) {
      let valid: string | undefined;
      try {
        valid = imageRefOf(image);
      } catch {
        // Malformed: as unreadable as a corrupt photo, and no retry fixes it.
        continue;
      }
      const [, mimeType, sha256] = valid!.split(":");
      ref = { mimeType, sha256 };
    }
    if (ref) {
      let bytes: Uint8Array | undefined;
      try {
        bytes = await store.get(blobKey(owner, ref.sha256));
      } catch {
        throw new TitleError("IMAGE_STORE_UNAVAILABLE");
      }
      if (
        !bytes ||
        createHash("sha256").update(bytes).digest("hex") !== ref.sha256
      )
        throw new TitleError("IMAGE_MISSING");
      data = Buffer.from(bytes);
      mime = ref.mimeType;
    } else if (image.startsWith("data:")) {
      mime = image.slice(5, image.indexOf(";"));
      data = Buffer.from(image.slice(image.indexOf(",") + 1), "base64");
    } else continue;
    let prepared;
    try {
      prepared = await modelImage(
        data,
        mime,
        Math.min(chatPhotoPixels, limit),
        undefined,
        Math.min(chatPhotoBytes, bytesLimit),
      );
    } catch {
      // Undecodable or oversized: retrying will not help, and the rule never
      // guesses from unreadable photos. Name the turn from the rest.
      continue;
    }
    parts.push({
      type: "file",
      mediaType: prepared.mime,
      data: prepared.data,
    });
  }
  return parts;
}

export async function backfillTitles(
  options: BackfillOptions,
): Promise<BackfillReport> {
  const { db, store, model } = options;
  const maxCalls = options.maxCalls ?? 200;
  const log = options.log ?? (() => {});
  const startedAt = new Date().toISOString();
  const manifest = (
    await db.query<{ id: string }>(
      "SELECT DISTINCT row_key AS id FROM agent_import_ledger WHERE table_name='agent_conversations' ORDER BY row_key",
    )
  ).map((row) => row.id);
  const done = new Map(
    (
      await db.query<{ conversation_id: string }>(
        "SELECT conversation_id FROM agent_title_backfill WHERE status<>'failed' AND rule_version=$1",
        [TITLE_RULE_VERSION],
      )
    ).map((row) => [row.conversation_id, true]),
  );
  // Only conversations without a final result under this rule: never attempted,
  // failed, or titled by an earlier rule version.
  const todo = manifest.filter((id) => !done.has(id));
  const missing: string[] = [];
  let attempted = 0;
  let consecutiveFailures = 0;
  for (const id of todo) {
    if (attempted >= maxCalls) break;
    // A run of failures means the model or store is down: stop, retry later.
    if (consecutiveFailures >= 3) break;
    const conversation = await db.one<{ owner_id: string; title: string }>(
      "SELECT owner_id,title FROM agent_conversations WHERE id=$1",
      [id],
    );
    if (!conversation) {
      missing.push(id);
      continue;
    }
    const messages = await db.query<{
      role: ChatMessage["role"];
      content: string;
      image: string | null;
      meta: string | null;
    }>(
      "SELECT role,content,image,meta FROM agent_messages WHERE conversation_id=$1 ORDER BY position",
      [id],
    );
    const turn: ChatMessage[] = messages.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.image ? { image: message.image } : {}),
    }));
    const question = firstQuestion(turn);
    const start = turn.findIndex((message) => message.role === "user");
    const end = turn.findIndex(
      (message, index) => index > start && message.role === "assistant",
    );
    const first =
      start === -1 ? [] : messages.slice(start, end === -1 ? undefined : end);
    const statements = first.flatMap((message) => {
      if (!message.meta) return [];
      const meta = JSON.parse(message.meta) as {
        problems?: { statement?: string }[];
      };
      return (meta.problems ?? []).flatMap((problem) =>
        problem.statement ? [problem.statement] : [],
      );
    });
    let status: "generated" | "fallback" | "failed";
    let errorCode: string | null = null;
    let title: string | null = null;
    attempted++;
    try {
      const parts = await photos(
        store,
        conversation.owner_id,
        first.flatMap((message) => (message.image ? [message.image] : [])),
      );
      // Nothing to name: no caption, no reply and no readable photo.
      if (
        !question.captions.length &&
        question.reply === undefined &&
        !parts.length
      )
        status = "fallback";
      else {
        title = await titleCandidate(
          model,
          question,
          "",
          statements,
          options.modelId,
          parts,
        );
        status = title === null ? "fallback" : "generated";
      }
      consecutiveFailures = 0;
    } catch (error) {
      status = "failed";
      errorCode =
        error instanceof TitleError
          ? error.code
          : error instanceof InvalidTitle ||
              error instanceof SyntaxError ||
              (error as Error)?.name === "ZodError"
            ? "INVALID_OUTPUT"
            : "MODEL_UNAVAILABLE";
      consecutiveFailures++;
    }
    await db.transaction(async (tx) => {
      // Only over the title that was read: a live first-turn title written
      // meanwhile (an imported unfinished turn the student completed) is kept.
      if (
        title !== null &&
        !(await tx.one(
          "UPDATE agent_conversations SET title=$1 WHERE id=$2 AND title=$3 RETURNING id",
          [title, id, conversation.title],
        ))
      ) {
        status = "fallback";
        errorCode = "TITLE_CHANGED";
      }
      await tx.run(
        `INSERT INTO agent_title_backfill(conversation_id,status,rule_version,attempts,error_code,updated_at)
        VALUES($1,$2,$3,1,$4,$5) ON CONFLICT(conversation_id) DO UPDATE SET status=excluded.status,
        rule_version=excluded.rule_version,attempts=agent_title_backfill.attempts+1,
        error_code=excluded.error_code,updated_at=excluded.updated_at`,
        [id, status, TITLE_RULE_VERSION, errorCode, Date.now()],
      );
    });
    log(`${id} ${status}${errorCode ? ` ${errorCode}` : ""}`);
  }
  const results = new Map(
    (
      await db.query<{
        conversation_id: string;
        status: string;
        error_code: string | null;
        rule_version: string;
      }>(
        "SELECT conversation_id,status,error_code,rule_version FROM agent_title_backfill",
      )
    ).map((row) => [row.conversation_id, row]),
  );
  const counts = { generated: 0, fallback: 0, failed: 0, pending: 0 };
  const retry: BackfillReport["retry"] = [];
  for (const id of manifest) {
    if (missing.includes(id)) continue;
    const result = results.get(id);
    if (!result || result.rule_version !== TITLE_RULE_VERSION) {
      counts.pending++;
      retry.push({ conversationId: id, status: "pending" });
    } else if (result.status === "failed") {
      counts.failed++;
      retry.push({
        conversationId: id,
        status: "failed",
        ...(result.error_code ? { errorCode: result.error_code } : {}),
      });
    } else counts[result.status as "generated" | "fallback"]++;
  }
  return {
    version: 1,
    ruleVersion: TITLE_RULE_VERSION,
    startedAt,
    finishedAt: new Date().toISOString(),
    manifest: manifest.length,
    attempted,
    counts,
    retry,
    missing,
    complete: retry.length === 0 && missing.length === 0,
  };
}
