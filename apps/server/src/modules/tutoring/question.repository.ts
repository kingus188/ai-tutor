import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  QuestionAnnotation,
  QuestionAsset,
  QuestionMeta,
} from "@ai-tutor/shared/question-meta";
import { questionMetaSchema } from "@ai-tutor/shared/question-meta";
import { AppError } from "../../http/errors";

/** Conversation attachments and completion-local metadata share the history transaction. */
export class QuestionRepository {
  constructor(private readonly db: DatabaseSync) {
    if (
      !db
        .prepare("PRAGMA table_info(agent_messages)")
        .all()
        .some((column) => column.name === "meta")
    )
      db.exec("ALTER TABLE agent_messages ADD COLUMN meta TEXT");
    db.exec(`CREATE TABLE IF NOT EXISTS agent_question_assets (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      source_position INTEGER NOT NULL, descriptor TEXT NOT NULL, image TEXT NOT NULL,
      FOREIGN KEY(conversation_id) REFERENCES agent_conversations(id)
    );
    CREATE TABLE IF NOT EXISTS agent_question_jobs (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      position INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
      error_code TEXT, updated_at INTEGER NOT NULL,
      UNIQUE(conversation_id,position),
      FOREIGN KEY(conversation_id) REFERENCES agent_conversations(id)
    );
    CREATE TABLE IF NOT EXISTS agent_question_drafts (
      execution_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL, state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_question_operations (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL, execution_id TEXT NOT NULL, position INTEGER NOT NULL
    );`);
    if (
      !this.db
        .prepare("PRAGMA table_info(agent_question_jobs)")
        .all()
        .some((column) => column.name === "result")
    )
      this.db.exec("ALTER TABLE agent_question_jobs ADD COLUMN result TEXT");
    if (
      !this.db
        .prepare("PRAGMA table_info(agent_question_drafts)")
        .all()
        .some((column) => column.name === "input_key")
    )
      this.db.exec(
        "ALTER TABLE agent_question_drafts ADD COLUMN input_key TEXT NOT NULL DEFAULT ''",
      );
  }

  commit(
    owner: string,
    conversationId: string,
    position: number,
    meta: QuestionMeta,
    assets: QuestionAsset[],
  ) {
    const parsed = questionMetaSchema.parse(meta);
    if (
      Buffer.byteLength(JSON.stringify(parsed)) > 128 * 1024 ||
      assets.reduce((sum, asset) => sum + Buffer.byteLength(asset.image), 0) >
        8 * 1024 * 1024
    )
      throw new AppError(
        413,
        "QUESTION_BUDGET_EXCEEDED",
        "题目资料超过保存上限",
      );
    for (const asset of assets) {
      const source = this.db
        .prepare(
          "SELECT image FROM agent_messages WHERE conversation_id=? AND position=? AND role='user'",
        )
        .get(conversationId, asset.sourcePosition);
      if (!source?.image || !asset.image.startsWith("data:image/"))
        throw new Error("Question image source is unavailable");
      const { image, ...descriptor } = asset;
      this.db
        .prepare(
          "INSERT INTO agent_question_assets(id,owner_id,conversation_id,source_position,descriptor,image) VALUES(?,?,?,?,?,?)",
        )
        .run(
          asset.id,
          owner,
          conversationId,
          asset.sourcePosition,
          JSON.stringify(descriptor),
          image,
        );
    }
    this.db
      .prepare(
        "UPDATE agent_messages SET meta=? WHERE conversation_id=? AND position=? AND role='user'",
      )
      .run(JSON.stringify(parsed), conversationId, position);
    const id = createHash("sha256")
      .update(`${owner}\n${conversationId}\n${position}`)
      .digest("hex");
    this.db
      .prepare(
        "INSERT INTO agent_question_jobs(id,owner_id,conversation_id,position,updated_at) VALUES(?,?,?,?,?)",
      )
      .run(id, owner, conversationId, position, Date.now());
  }

  asset(owner: string, conversationId: string, id: string): QuestionAsset {
    const row = this.db
      .prepare(
        `SELECT a.descriptor,a.image FROM agent_question_assets a
      JOIN agent_conversations c ON c.id=a.conversation_id
      WHERE a.id=? AND a.owner_id=? AND a.conversation_id=? AND c.deleted_at IS NULL`,
      )
      .get(id, owner, conversationId);
    if (!row) throw new AppError(404, "QUESTION_ASSET_NOT_FOUND", "题图不存在");
    return {
      ...JSON.parse(String(row.descriptor)),
      image: String(row.image),
    } as QuestionAsset;
  }

  saveDraft(
    owner: string,
    conversationId: string,
    executionId: string,
    state: { meta: QuestionMeta; assets: QuestionAsset[] },
    inputKey = "",
  ) {
    const execution = this.db
      .prepare(
        `SELECT 1 FROM agent_executions e JOIN agent_conversations c ON c.id=e.conversation_id
      WHERE e.id=? AND e.owner_id=? AND e.conversation_id=? AND e.status='running' AND c.deleted_at IS NULL`,
      )
      .get(executionId, owner, conversationId);
    if (!execution)
      throw new AppError(409, "EXECUTION_STATE_CHANGED", "执行已结束");
    this.db
      .prepare(
        `INSERT INTO agent_question_drafts(execution_id,owner_id,conversation_id,state,input_key) VALUES(?,?,?,?,?)
      ON CONFLICT(execution_id) DO UPDATE SET state=excluded.state WHERE owner_id=excluded.owner_id AND conversation_id=excluded.conversation_id`,
      )
      .run(executionId, owner, conversationId, JSON.stringify(state), inputKey);
  }

  draft(
    owner: string,
    conversationId: string,
    executionId: string,
    inputKey = "",
  ): { meta: QuestionMeta; assets: QuestionAsset[] } | undefined {
    const row = this.db
      .prepare(
        `SELECT d.state FROM agent_question_drafts d JOIN agent_conversations c ON c.id=d.conversation_id
      WHERE d.execution_id=? AND d.owner_id=? AND d.conversation_id=? AND c.deleted_at IS NULL`,
      )
      .get(executionId, owner, conversationId);
    if (row)
      return JSON.parse(String(row.state)) as {
        meta: QuestionMeta;
        assets: QuestionAsset[];
      };
    if (!inputKey) return undefined;
    const previous = this.db
      .prepare(
        `SELECT d.state FROM agent_question_drafts d JOIN agent_executions e ON e.id=d.execution_id
      JOIN agent_executions current ON current.id=? JOIN agent_conversations c ON c.id=d.conversation_id
      WHERE d.owner_id=? AND d.conversation_id=? AND d.input_key=? AND e.base_revision=current.base_revision
      AND current.owner_id=d.owner_id AND current.conversation_id=d.conversation_id AND c.deleted_at IS NULL
      AND e.status IN ('failed','interrupted','cancelled') ORDER BY e.start_order DESC LIMIT 1`,
      )
      .get(executionId, owner, conversationId, inputKey);
    return previous
      ? (JSON.parse(String(previous.state)) as {
          meta: QuestionMeta;
          assets: QuestionAsset[];
        })
      : undefined;
  }

  forgetDraft(owner: string, executionId: string) {
    this.db
      .prepare(
        "DELETE FROM agent_question_drafts WHERE execution_id=? AND owner_id=?",
      )
      .run(executionId, owner);
  }

  bindOperation(
    id: string,
    owner: string,
    conversationId: string,
    executionId: string,
    position: number,
  ) {
    const old = this.db
      .prepare("SELECT * FROM agent_question_operations WHERE id=?")
      .get(id);
    if (
      old &&
      (old.owner_id !== owner ||
        old.execution_id !== executionId ||
        old.conversation_id !== conversationId ||
        old.position !== position)
    )
      throw new AppError(
        409,
        "QUESTION_OPERATION_CONFLICT",
        "题目整理任务不一致",
      );
    this.db
      .prepare(
        "INSERT OR IGNORE INTO agent_question_operations(id,owner_id,conversation_id,execution_id,position) VALUES(?,?,?,?,?)",
      )
      .run(id, owner, conversationId, executionId, position);
  }

  claim() {
    this.db
      .prepare(
        "UPDATE agent_question_jobs SET status='failed',error_code='ORGANIZATION_INTERRUPTED' WHERE status='running' AND attempts>=3 AND updated_at<?",
      )
      .run(Date.now() - 60_000);
    return this.db
      .prepare(
        `UPDATE agent_question_jobs SET status='running',attempts=attempts+1,updated_at=?
      WHERE id=(SELECT j.id FROM agent_question_jobs j JOIN agent_conversations c ON c.id=j.conversation_id
        WHERE c.deleted_at IS NULL AND j.attempts<3 AND ((j.status IN ('pending','retry') AND j.next_attempt_at<=?)
        OR (j.status='running' AND j.updated_at<?)) ORDER BY j.updated_at LIMIT 1) RETURNING *`,
      )
      .get(Date.now(), Date.now(), Date.now() - 60_000);
  }

  revision(owner: string, conversationId: string): number {
    const row = this.db
      .prepare(
        "SELECT revision FROM agent_conversations WHERE id=? AND owner_id=? AND deleted_at IS NULL",
      )
      .get(conversationId, owner);
    if (!row) throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在");
    return Number(row.revision);
  }

  finishJob(
    id: string,
    attempt: number,
    result: string,
    meta: QuestionMeta,
    revision: number,
  ) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const job = this.db
        .prepare(
          `UPDATE agent_question_jobs SET status='completed',result=?,error_code=NULL,updated_at=?
      WHERE id=? AND status='running' AND attempts=? AND EXISTS(SELECT 1 FROM agent_conversations c WHERE c.id=conversation_id AND c.deleted_at IS NULL AND c.revision=?)`,
        )
        .run(result, Date.now(), id, attempt, revision);
      if (!job.changes)
        this.db
          .prepare(
            "UPDATE agent_question_jobs SET status='failed',error_code='SOURCE_CHANGED',updated_at=? WHERE id=? AND status='running' AND attempts=?",
          )
          .run(Date.now(), id, attempt);
      if (job.changes)
        this.db
          .prepare(
            `UPDATE agent_messages SET meta=? WHERE role='user' AND (conversation_id,position)=
        (SELECT conversation_id,position FROM agent_question_jobs WHERE id=?)`,
          )
          .run(JSON.stringify(questionMetaSchema.parse(meta)), id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  failJob(id: string, attempt: number) {
    this.db
      .prepare(
        "UPDATE agent_question_jobs SET status=?,error_code='ORGANIZATION_FAILED',next_attempt_at=?,updated_at=? WHERE id=? AND status='running' AND attempts=?",
      )
      .run(
        attempt >= 3 ? "failed" : "retry",
        Date.now() + 30_000 * attempt,
        Date.now(),
        id,
        attempt,
      );
  }

  exportOperation(owner: string, id: string) {
    const operation = this.db
      .prepare(
        "SELECT * FROM agent_question_operations WHERE id=? AND owner_id=?",
      )
      .get(id, owner);
    if (!operation) return { status: "pending" as const };
    const conversation = this.db
      .prepare(
        "SELECT deleted_at FROM agent_conversations WHERE id=? AND owner_id=?",
      )
      .get(operation.conversation_id!, owner);
    if (!conversation || conversation.deleted_at !== null)
      return { status: "stopped" as const };
    const job = this.db
      .prepare(
        "SELECT * FROM agent_question_jobs WHERE conversation_id=? AND position=? AND owner_id=?",
      )
      .get(operation.conversation_id!, operation.position!, owner);
    if (!job) {
      const execution = this.db
        .prepare(
          "SELECT status FROM agent_executions WHERE id=? AND owner_id=?",
        )
        .get(operation.execution_id!, owner);
      return {
        status:
          execution &&
          ["cancelled", "failed"].includes(String(execution.status))
            ? ("stopped" as const)
            : ("pending" as const),
      };
    }
    if (job.status !== "completed")
      return {
        status:
          job.status === "failed" ? ("failed" as const) : ("pending" as const),
      };
    const result = JSON.parse(String(job.result)) as {
      events: { question: QuestionAnnotation }[];
    };
    const attemptKey = (q: {
      id: string;
      attempt?: { position: number; quote: string; assetId?: string };
    }) =>
      JSON.stringify([
        q.id,
        q.attempt?.position,
        q.attempt?.quote,
        q.attempt?.assetId ?? null,
      ]);
    const newer = new Set(
      this.db
        .prepare(
          "SELECT meta FROM agent_messages WHERE conversation_id=? AND position>? AND meta IS NOT NULL",
        )
        .all(operation.conversation_id!, operation.position!)
        .flatMap((row) =>
          questionMetaSchema
            .parse(JSON.parse(String(row.meta)))
            .problems.filter((question) => question.retractsMistake)
            .map(attemptKey),
        ),
    );
    const current = {
      ...result,
      events: result.events.filter(
        (event) => !newer.has(attemptKey(event.question)),
      ),
    };
    return {
      status: "completed" as const,
      result: current,
      fingerprint: createHash("sha256")
        .update(JSON.stringify(current))
        .digest("hex"),
    };
  }

  status(owner: string, conversationId: string) {
    return this.db
      .prepare(
        `SELECT j.position,j.status,j.error_code AS errorCode FROM agent_question_jobs j JOIN agent_conversations c ON c.id=j.conversation_id
      WHERE c.id=? AND c.owner_id=? AND c.deleted_at IS NULL ORDER BY j.position`,
      )
      .all(conversationId, owner);
  }
  operation(owner: string, conversationId: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT id FROM agent_question_operations WHERE owner_id=? AND conversation_id=? ORDER BY position DESC,rowid DESC LIMIT 1",
      )
      .get(owner, conversationId);
    return row ? String(row.id) : undefined;
  }
}
