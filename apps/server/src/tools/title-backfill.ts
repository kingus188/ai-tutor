import { createHash, randomUUID } from "node:crypto";
import type { ChatMessage } from "@ai-tutor/shared";
import { APICallError, type FilePart, type LanguageModel } from "ai";
import { AppError } from "../http/errors";
import type { Database } from "../infra/db/database";
import { chatPhotoBytes, chatPhotoPixels } from "../infra/llm/chat-images";
import { modelImage } from "../infra/llm/model-image";
import type { ObjectStore } from "../infra/storage/object-store";
import {
  firstQuestion,
  InvalidTitle,
  provisionalTitle,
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
  /** Model calls this run made (bounded by maxCalls). */
  modelCalls: number;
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
  /** Manifest IDs deleted from the target since the import: nothing to title. */
  missing: string[];
  /** True when every manifest ID still in the target has a final result. */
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
  const readable: { data: Buffer; mime: string }[] = [];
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
      // Missing or corrupt: no retry brings it back; name the turn from the rest.
      if (
        !bytes ||
        createHash("sha256").update(bytes).digest("hex") !== ref.sha256
      )
        continue;
      data = Buffer.from(bytes);
      mime = ref.mimeType;
    } else {
      const match =
        /^data:(image\/[A-Za-z0-9.+-]{1,40});base64,([A-Za-z0-9+/]+={0,2})$/.exec(
          image,
        );
      if (!match) continue;
      mime = match[1].toLowerCase();
      data = Buffer.from(match[2], "base64");
    }
    readable.push({ data, mime });
  }
  // A title needs the gist, not full detail: the readable photos share one
  // photo's pixel and byte budget, keeping each request small. A photo that cannot be read
  // or fit its share is dropped (retrying will not help, and the rule never
  // guesses from unreadable photos), and the rest share again without it.
  let usable = readable;
  for (;;) {
    const limit = Math.floor(chatPhotoPixels / Math.max(1, usable.length));
    const bytesLimit = Math.floor(chatPhotoBytes / Math.max(1, usable.length));
    const parts: FilePart[] = [];
    const kept: typeof usable = [];
    for (const photo of usable) {
      try {
        const prepared = await modelImage(
          photo.data,
          photo.mime,
          limit,
          undefined,
          bytesLimit,
        );
        parts.push({
          type: "file",
          mediaType: prepared.mime,
          data: prepared.data,
        });
        kept.push(photo);
      } catch (error) {
        // A fault of this photo; anything else (the image library failing to
        // load, say) is this machine's, and the next run retries the turn.
        if (!(error instanceof AppError))
          throw new TitleError("IMAGE_PROCESSING_UNAVAILABLE");
      }
    }
    if (kept.length === usable.length) return parts;
    usable = kept;
  }
}

const LEASE_MS = 10 * 60_000;
// Statuses that refuse a request's content rather than the caller.
const REFUSED = new Set([400, 413, 415, 422]);
const refused = (error: unknown) =>
  APICallError.isInstance(error) &&
  !error.isRetryable &&
  REFUSED.has(error.statusCode ?? 0);

/** Take or renew the single run lease; false when another run holds it. */
async function lease(db: Database, holder: string) {
  const now = Date.now();
  return !!(await db.one(
    `INSERT INTO agent_title_backfill_lease(id,holder,expires_at) VALUES(1,$1,$2)
    ON CONFLICT(id) DO UPDATE SET holder=excluded.holder,expires_at=excluded.expires_at
    WHERE agent_title_backfill_lease.holder=$1 OR agent_title_backfill_lease.expires_at<$3
    RETURNING id`,
    [holder, now + LEASE_MS, now],
  ));
}

export class BackfillRunning extends Error {}

export async function backfillTitles(
  options: BackfillOptions,
): Promise<BackfillReport> {
  // Two runs would title the same conversations twice and double the calls.
  const holder = randomUUID();
  if (!(await lease(options.db, holder)))
    throw new BackfillRunning("another title backfill is running");
  // Renewed while a slow conversation is in progress, and checked before each
  // write: a run that lost its lease writes nothing more.
  let held = true;
  let renewing: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    renewing = lease(options.db, holder).then(
      (ok) => (held &&= ok),
      () => {},
    );
  }, LEASE_MS / 5);
  timer.unref();
  try {
    return await backfill(options, async () => {
      held &&= await lease(options.db, holder);
      return held;
    });
  } finally {
    clearInterval(timer);
    // A renewal already sent must land before the release, not after it.
    await renewing;
    try {
      await options.db.run(
        "UPDATE agent_title_backfill_lease SET expires_at=0 WHERE holder=$1",
        [holder],
      );
    } catch (error) {
      // Never in place of the error that ended the run; the lease expires.
      options.log?.(`lease release failed: ${(error as Error).message}`);
    }
  }
}

async function backfill(
  options: BackfillOptions,
  renew: () => Promise<boolean>,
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
  // The first run records every conversation's current title as its baseline:
  // a title the service writes later (a live first turn) is never replaced.
  await db.run(
    `INSERT INTO agent_title_backfill(conversation_id,status,rule_version,attempts,base_title,updated_at)
    SELECT c.id,'pending',$1,0,c.title,$2 FROM agent_conversations c
    WHERE c.id IN (SELECT row_key FROM agent_import_ledger WHERE table_name='agent_conversations')
    ON CONFLICT(conversation_id) DO NOTHING`,
    [TITLE_RULE_VERSION, Date.now()],
  );
  const done = new Map(
    (
      await db.query<{ conversation_id: string }>(
        "SELECT conversation_id FROM agent_title_backfill WHERE status IN ('generated','fallback') AND rule_version=$1",
        [TITLE_RULE_VERSION],
      )
    ).map((row) => [row.conversation_id, true]),
  );
  // Only conversations without a final result under this rule: never attempted,
  // failed, or titled by an earlier rule version.
  // Never-attempted conversations first; earlier failures go last, so a few
  // stubborn ones cannot hold back the rest.
  const failedBefore = new Map(
    (
      await db.query<{ conversation_id: string; invalid_outputs: number }>(
        "SELECT conversation_id,invalid_outputs FROM agent_title_backfill WHERE status='failed' AND rule_version=$1",
        [TITLE_RULE_VERSION],
      )
    ).map((row) => [row.conversation_id, row.invalid_outputs]),
  );
  // Deleted from the target since the import: nothing to title.
  const missing = (
    await db.query<{ id: string }>(
      `SELECT DISTINCT l.row_key AS id FROM agent_import_ledger l
      LEFT JOIN agent_conversations c ON c.id = l.row_key
      WHERE l.table_name = 'agent_conversations' AND c.id IS NULL ORDER BY l.row_key`,
    )
  ).map((row) => row.id);
  const gone = new Set(missing);
  const todo = [
    ...manifest.filter(
      (id) => !done.has(id) && !failedBefore.has(id) && !gone.has(id),
    ),
    ...manifest.filter((id) => failedBefore.has(id) && !gone.has(id)),
  ];
  let attempted = 0;
  let modelCalls = 0;
  let consecutiveOutages = 0;
  // Has the model answered under this rule version (this run or an earlier one)?
  let modelWorks = !!(await db.one(
    "SELECT 1 FROM agent_title_backfill WHERE rule_version=$1 AND answered LIMIT 1",
    [TITLE_RULE_VERSION],
  ));
  for (const id of todo) {
    if (modelCalls >= maxCalls) break;
    if (!(await renew()))
      throw new BackfillRunning("title backfill lease lost");
    // Three outages in a row mean the model or store is down: stop, retry later.
    if (consecutiveOutages >= 3) break;
    // A conversation without a baseline row yet (removed by hand, or imported
    // after this run began) gets one now.
    await db.run(
      `INSERT INTO agent_title_backfill(conversation_id,status,rule_version,attempts,base_title,updated_at)
      SELECT id,'pending',$2,0,title,$3 FROM agent_conversations WHERE id=$1
      ON CONFLICT(conversation_id) DO NOTHING`,
      [id, TITLE_RULE_VERSION, Date.now()],
    );
    const conversation = await db.one<{
      owner_id: string;
      title: string;
      current: string;
    }>(
      "SELECT c.owner_id,b.base_title AS title,c.title AS current FROM agent_conversations c JOIN agent_title_backfill b ON b.conversation_id=c.id WHERE c.id=$1",
      [id],
    );
    if (!conversation) {
      // Deleted while this run was working.
      gone.add(id);
      missing.push(id);
      continue;
    }
    const messages = await db.query<{
      position: number;
      role: ChatMessage["role"];
      content: string;
      image: string | null;
      meta: string | null;
    }>(
      "SELECT position,role,content,image,meta FROM agent_messages WHERE conversation_id=$1 ORDER BY position",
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
      // Recognized statements are optional evidence: unreadable meta adds none.
      try {
        const problems = (
          JSON.parse(message.meta ?? "null") as {
            problems?: unknown;
          } | null
        )?.problems;
        return Array.isArray(problems)
          ? problems.flatMap((problem) =>
              typeof problem?.statement === "string" ? [problem.statement] : [],
            )
          : [];
      } catch {
        return [];
      }
    });
    let status: "generated" | "fallback" | "failed";
    let errorCode: string | null = null;
    let invalidOutputs = failedBefore.get(id) ?? 0;
    let answered = false;
    let title: string | null = null;
    attempted++;
    // The first turn was finished after the import: the service titled it then,
    // whether before or after this backfill first ran, and that title stays,
    // unless live naming failed and left a provisional title.
    // Retitled by something else since the baseline: that title stays too.
    const provisional = new Set([
      provisionalTitle(turn),
      question.captions.join(" "),
      "图片提问",
      "新对话",
    ]);
    const titleKept =
      conversation.current !== conversation.title ||
      (end !== -1 &&
        !provisional.has(conversation.current) &&
        !(await db.one(
          "SELECT 1 FROM agent_import_ledger WHERE table_name='agent_messages' AND row_key=$1",
          [`${id}/${messages[end].position}`],
        )));
    try {
      const parts = titleKept
        ? []
        : await photos(
            store,
            conversation.owner_id,
            first.flatMap((message) => (message.image ? [message.image] : [])),
          );
      if (titleKept) {
        status = "fallback";
        errorCode = "TITLE_CHANGED";
      }
      // Nothing to name: no caption, no reply and no readable photo.
      else if (
        !question.captions.length &&
        !question.reply?.trim() &&
        !statements.length &&
        !parts.length
      ) {
        // Not an answer from the model: kept apart from its null titles.
        status = "fallback";
        errorCode = "NO_EVIDENCE";
      } else {
        // As in a live turn: the question with its recognized statements and the
        // photos the model actually receives, then the tutor's first reply.
        const ask = (photos: FilePart[]) => {
          modelCalls++;
          return titleCandidate(
            model,
            { ...question, images: photos.length, reply: undefined },
            question.reply ?? "",
            statements,
            options.modelId,
            photos,
            // Offline: a slower model is no outage.
            60_000,
          );
        };
        try {
          title = await ask(parts);
        } catch (error) {
          // The photos may be what the provider refuses: name the turn from its
          // words alone, when it has any and the budget allows one more call.
          if (
            !parts.length ||
            !refused(error) ||
            !(
              question.captions.length ||
              !!question.reply?.trim() ||
              statements.length
            )
          )
            throw error;
          // No call left for the words-only request: not this turn's fault.
          if (modelCalls >= maxCalls) throw new TitleError("CALL_BUDGET");
          title = await ask([]);
        }
        status = title === null ? "fallback" : "generated";
        answered = true;
        modelWorks = true;
      }
      invalidOutputs = 0;
      consecutiveOutages = 0;
    } catch (error) {
      status = "failed";
      errorCode =
        error instanceof TitleError
          ? error.code
          : error instanceof InvalidTitle ||
              error instanceof SyntaxError ||
              (error as Error)?.name === "ZodError"
            ? "INVALID_OUTPUT"
            : // The provider refused this request's content for good (e.g. a
              // photo it cannot take). Authentication, permission and
              // unknown-model errors are configuration: outages, not refusals.
              refused(error)
              ? "MODEL_REJECTED"
              : "MODEL_UNAVAILABLE";
      // An unusable answer or a refusal is held against this turn only once the
      // model has answered usably under this rule; before that it may be
      // configuration (a model that never answers in the expected form, say),
      // and stops the run.
      if (
        (errorCode === "INVALID_OUTPUT" || errorCode === "MODEL_REJECTED") &&
        modelWorks
      ) {
        consecutiveOutages = 0;
        // Three unusable answers or refusals for this turn (outages between them
        // not counted): there is no title to give, and the title stays.
        invalidOutputs++;
        if (invalidOutputs >= 3) status = "fallback";
      } else consecutiveOutages++;
    }
    if (!(await renew()))
      throw new BackfillRunning("title backfill lease lost");
    await db.transaction(async (tx) => {
      // Only over the baseline title: a live first-turn title written since (an
      // imported unfinished turn the student completed) is kept.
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
        // A title this backfill wrote becomes the baseline a later rule replaces.
        `UPDATE agent_title_backfill SET status=$2,rule_version=$3,attempts=attempts+1,
        invalid_outputs=$4,error_code=$5,updated_at=$6,base_title=COALESCE($7,base_title),
        answered=$8 WHERE conversation_id=$1`,
        [
          id,
          status,
          TITLE_RULE_VERSION,
          invalidOutputs,
          errorCode,
          Date.now(),
          status === "generated" ? title : null,
          answered,
        ],
      );
    });
    log(`${id} ${status}${errorCode ? ` ${errorCode}` : ""}`);
  }
  // Including ones deleted while this run worked (their results went with them).
  for (const row of await db.query<{ id: string }>(
    `SELECT DISTINCT l.row_key AS id FROM agent_import_ledger l
    LEFT JOIN agent_conversations c ON c.id = l.row_key
    WHERE l.table_name = 'agent_conversations' AND c.id IS NULL ORDER BY l.row_key`,
  ))
    if (!gone.has(row.id)) {
      gone.add(row.id);
      missing.push(row.id);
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
    if (gone.has(id)) continue;
    const result = results.get(id);
    if (
      !result ||
      result.status === "pending" ||
      result.rule_version !== TITLE_RULE_VERSION
    ) {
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
    modelCalls,
    counts,
    retry,
    missing,
    complete: retry.length === 0,
  };
}
