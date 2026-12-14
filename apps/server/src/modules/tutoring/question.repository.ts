import { createHash } from "node:crypto";
import type { Database, Queryable } from "../../infra/db/database";
import type {
  QuestionAsset,
  QuestionMeta,
} from "@ai-tutor/shared/question-meta";
import { questionMetaSchema } from "@ai-tutor/shared/question-meta";
import type { SharedOriginals } from "./shared-originals";
import { AppError } from "../../http/errors";

// Saved with the same history transaction: one metadata document, and the crops it names.
const QUESTION_META_MAX_BYTES = 128 * 1024;
const QUESTION_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
// A job is retried with a growing delay and abandoned once it stops making progress.
const JOB_STALE_AFTER_MS = 60_000;
const RETRY_DELAY_BASE_MS = 30_000;

/** Conversation attachments and completion-local metadata share the history transaction. */
export class QuestionRepository {
  constructor(private readonly db: Database) {}

  /** Runs inside the history transaction `tx`. */
  async commit(
    tx: Queryable,
    owner: string,
    conversationId: string,
    position: number,
    meta: QuestionMeta,
    assets: QuestionAsset[],
    originals?: SharedOriginals,
  ) {
    const parsed = questionMetaSchema.parse(meta);
    if (
      Buffer.byteLength(JSON.stringify(parsed)) > QUESTION_META_MAX_BYTES ||
      assets.reduce((sum, asset) => sum + Buffer.byteLength(asset.image), 0) >
        QUESTION_IMAGE_MAX_BYTES
    )
      throw new AppError(
        413,
        "QUESTION_BUDGET_EXCEEDED",
        "题目资料超过保存上限",
      );
    for (const asset of assets) {
      const source = await tx.one<{ image: string | null }>(
        "SELECT image FROM agent_messages WHERE conversation_id=$1 AND position=$2 AND role='user'",
        [conversationId, asset.sourcePosition],
      );
      if (!source?.image || !asset.image.startsWith("data:image/"))
        throw new Error("Question image source is unavailable");
      const { image, ...descriptor } = asset;
      await tx.run(
        "INSERT INTO agent_question_assets(id,owner_id,conversation_id,source_position,descriptor,image) VALUES($1,$2,$3,$4,$5,$6)",
        [
          asset.id,
          owner,
          conversationId,
          asset.sourcePosition,
          JSON.stringify(descriptor),
          originals?.stored(image) ?? image,
        ],
      );
    }
    await tx.run(
      "UPDATE agent_messages SET meta=$1 WHERE conversation_id=$2 AND position=$3 AND role='user'",
      [JSON.stringify(parsed), conversationId, position],
    );
    const id = createHash("sha256")
      .update(`${owner}\n${conversationId}\n${position}`)
      .digest("hex");
    await tx.run(
      "INSERT INTO agent_question_jobs(id,owner_id,conversation_id,position,updated_at) VALUES($1,$2,$3,$4,$5)",
      [id, owner, conversationId, position, Date.now()],
    );
  }

  async asset(
    owner: string,
    conversationId: string,
    id: string,
  ): Promise<QuestionAsset> {
    const row = await this.db.one<{ descriptor: string; image: string }>(
      `SELECT a.descriptor,a.image FROM agent_question_assets a
      JOIN agent_conversations c ON c.id=a.conversation_id
      WHERE a.id=$1 AND a.owner_id=$2 AND a.conversation_id=$3 AND c.deleted_at IS NULL`,
      [id, owner, conversationId],
    );
    if (!row) throw new AppError(404, "QUESTION_ASSET_NOT_FOUND", "题图不存在");
    return { ...JSON.parse(row.descriptor), image: row.image } as QuestionAsset;
  }

  /** Preload a conversation's persisted question assets by ID (missing IDs are omitted). */
  async assets(
    owner: string,
    conversationId: string,
    ids: string[],
  ): Promise<Map<string, QuestionAsset>> {
    if (!ids.length) return new Map();
    const rows = await this.db.query<{
      id: string;
      descriptor: string;
      image: string;
    }>(
      `SELECT a.id,a.descriptor,a.image FROM agent_question_assets a
      JOIN agent_conversations c ON c.id=a.conversation_id
      WHERE a.id=ANY($1::text[]) AND a.owner_id=$2 AND a.conversation_id=$3 AND c.deleted_at IS NULL`,
      [ids, owner, conversationId],
    );
    return new Map(
      rows.map((row) => [
        row.id,
        { ...JSON.parse(row.descriptor), image: row.image } as QuestionAsset,
      ]),
    );
  }

  saveDraft(
    owner: string,
    conversationId: string,
    executionId: string,
    state: { meta: QuestionMeta; assets: QuestionAsset[] },
    inputKey = "",
  ): Promise<void> {
    return this.db.transaction(async (tx) => {
      const execution = await tx.one(
        `SELECT 1 FROM agent_executions e JOIN agent_conversations c ON c.id=e.conversation_id
      WHERE e.id=$1 AND e.owner_id=$2 AND e.conversation_id=$3 AND e.status='running' AND c.deleted_at IS NULL`,
        [executionId, owner, conversationId],
      );
      if (!execution)
        throw new AppError(409, "EXECUTION_STATE_CHANGED", "执行已结束");
      await tx.run(
        `INSERT INTO agent_question_drafts(execution_id,owner_id,conversation_id,state,input_key) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(execution_id) DO UPDATE SET state=excluded.state
      WHERE agent_question_drafts.owner_id=excluded.owner_id AND agent_question_drafts.conversation_id=excluded.conversation_id`,
        [executionId, owner, conversationId, JSON.stringify(state), inputKey],
      );
    });
  }

  async draft(
    owner: string,
    conversationId: string,
    executionId: string,
    inputKey = "",
  ): Promise<{ meta: QuestionMeta; assets: QuestionAsset[] } | undefined> {
    const row = await this.db.one<{ state: string }>(
      `SELECT d.state FROM agent_question_drafts d JOIN agent_conversations c ON c.id=d.conversation_id
      WHERE d.execution_id=$1 AND d.owner_id=$2 AND d.conversation_id=$3 AND c.deleted_at IS NULL`,
      [executionId, owner, conversationId],
    );
    if (row) return JSON.parse(row.state);
    if (!inputKey) return undefined;
    const previous = await this.db.one<{ state: string }>(
      `SELECT d.state FROM agent_question_drafts d JOIN agent_executions e ON e.id=d.execution_id
      JOIN agent_executions current ON current.id=$1 JOIN agent_conversations c ON c.id=d.conversation_id
      WHERE d.owner_id=$2 AND d.conversation_id=$3 AND d.input_key=$4 AND e.base_revision=current.base_revision
      AND current.owner_id=d.owner_id AND current.conversation_id=d.conversation_id AND c.deleted_at IS NULL
      AND e.status IN ('failed','interrupted','cancelled') ORDER BY e.start_order DESC LIMIT 1`,
      [executionId, owner, conversationId, inputKey],
    );
    return previous ? JSON.parse(previous.state) : undefined;
  }

  /** Runs inside the history transaction `tx`. */
  async forgetDraft(tx: Queryable, owner: string, executionId: string) {
    await tx.run(
      "DELETE FROM agent_question_drafts WHERE execution_id=$1 AND owner_id=$2",
      [executionId, owner],
    );
  }

  claim() {
    return this.db.transaction(async (tx) => {
      await tx.run(
        "UPDATE agent_question_jobs SET status='failed',error_code='ORGANIZATION_INTERRUPTED' WHERE status='running' AND attempts>=3 AND updated_at<$1",
        [Date.now() - JOB_STALE_AFTER_MS],
      );
      return tx.one<Record<string, unknown>>(
        `UPDATE agent_question_jobs SET status='running',attempts=attempts+1,updated_at=$1
      WHERE id=(SELECT j.id FROM agent_question_jobs j JOIN agent_conversations c ON c.id=j.conversation_id
        WHERE c.deleted_at IS NULL AND j.attempts<3 AND ((j.status IN ('pending','retry') AND j.next_attempt_at<=$2)
        OR (j.status='running' AND j.updated_at<$3)) ORDER BY j.updated_at LIMIT 1) RETURNING *`,
        [Date.now(), Date.now(), Date.now() - JOB_STALE_AFTER_MS],
      );
    });
  }

  async revision(owner: string, conversationId: string): Promise<number> {
    const row = await this.db.one<{ revision: number }>(
      "SELECT revision FROM agent_conversations WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL",
      [conversationId, owner],
    );
    if (!row) throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在");
    return Number(row.revision);
  }

  finishJob(
    id: string,
    attempt: number,
    result: string,
    meta: QuestionMeta,
    revision: number,
  ): Promise<void> {
    return this.db.transaction(async (tx) => {
      const job = await tx.run(
        `UPDATE agent_question_jobs SET status='completed',result=$1,error_code=NULL,updated_at=$2
      WHERE id=$3 AND status='running' AND attempts=$4 AND EXISTS(SELECT 1 FROM agent_conversations c WHERE c.id=agent_question_jobs.conversation_id AND c.deleted_at IS NULL AND c.revision=$5)`,
        [result, Date.now(), id, attempt, revision],
      );
      if (!job)
        await tx.run(
          "UPDATE agent_question_jobs SET status='failed',error_code='SOURCE_CHANGED',updated_at=$1 WHERE id=$2 AND status='running' AND attempts=$3",
          [Date.now(), id, attempt],
        );
      else
        await tx.run(
          `UPDATE agent_messages SET meta=$1 WHERE role='user' AND (conversation_id,position)=
        (SELECT conversation_id,position FROM agent_question_jobs WHERE id=$2)`,
          [JSON.stringify(questionMetaSchema.parse(meta)), id],
        );
    });
  }

  async failJob(id: string, attempt: number) {
    await this.db.run(
      "UPDATE agent_question_jobs SET status=$1,error_code='ORGANIZATION_FAILED',next_attempt_at=$2,updated_at=$3 WHERE id=$4 AND status='running' AND attempts=$5",
      [
        attempt >= 3 ? "failed" : "retry",
        Date.now() + RETRY_DELAY_BASE_MS * attempt,
        Date.now(),
        id,
        attempt,
      ],
    );
  }

  status(owner: string, conversationId: string) {
    return this.db.query<{
      position: number;
      status: string;
      errorCode: string | null;
    }>(
      `SELECT j.position,j.status,j.error_code AS "errorCode" FROM agent_question_jobs j JOIN agent_conversations c ON c.id=j.conversation_id
      WHERE c.id=$1 AND c.owner_id=$2 AND c.deleted_at IS NULL ORDER BY j.position`,
      [conversationId, owner],
    );
  }
}
