import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { REQUEST_MAX_BYTES, type TutoringChatRequest } from "@ai-tutor/shared";
import { AppError } from "../../http/errors";

const processKey = randomUUID();
export type ExecutionStatus =
  "running" | "completed" | "interrupted" | "cancelled" | "failed";
interface ExecutionRow {
  id: string;
  conversation_id: string;
  status: ExecutionStatus;
  request: string;
  answer: string;
  error_code: string | null;
  base_revision: number;
  updated_at: number;
}

export function assertAnswerSize(answer: string) {
  if (
    Buffer.byteLength(
      JSON.stringify({ role: "assistant", content: answer }),
      "utf8",
    ) > REQUEST_MAX_BYTES
  )
    throw new AppError(413, "ANSWER_TOO_LARGE", "回答超过保存上限，本轮未完成");
}

export class ExecutionRepository {
  private readonly active = new Map<
    string,
    {
      retrying?: boolean;
      reasoning: { text: string };
      abort: () => void;
      done: Promise<void>;
      release: () => void;
    }
  >();
  private closing = false;

  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_executions (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
      status TEXT NOT NULL, request TEXT NOT NULL, base_revision INTEGER NOT NULL,
      answer TEXT NOT NULL DEFAULT '', error_code TEXT, process_key TEXT NOT NULL, updated_at INTEGER NOT NULL,
      start_order INTEGER NOT NULL
    ); CREATE INDEX IF NOT EXISTS agent_executions_conversation ON agent_executions(conversation_id,start_order);`);
    // This service has one Node writer; both HTTP listeners share this repository.
    db.prepare(
      "UPDATE agent_executions SET status='interrupted',error_code='PROCESS_INTERRUPTED' WHERE status='running' AND process_key<>?",
    ).run(processKey);
  }

  private row(owner: string, id: string): ExecutionRow {
    const row = this.db
      .prepare(
        "SELECT e.* FROM agent_executions e JOIN agent_conversations c ON c.id=e.conversation_id WHERE e.id=? AND e.owner_id=? AND c.deleted_at IS NULL",
      )
      .get(id, owner) as unknown as ExecutionRow | undefined;
    if (!row) throw new AppError(404, "EXECUTION_NOT_FOUND", "执行不存在");
    return row;
  }

  detail(owner: string, id: string) {
    const row = this.row(owner, id);
    const request = JSON.parse(row.request) as TutoringChatRequest;
    const input =
      row.status === "completed" ? undefined : request.messages.at(-1);
    return {
      id: row.id,
      conversationId: row.conversation_id,
      status: row.status,
      answer: row.status === "completed" ? "" : row.answer,
      input: (request.turnSize ?? 1) > 1 ? undefined : input,
      inputs:
        input && (request.turnSize ?? 1) > 1
          ? request.messages.slice(-request.turnSize!)
          : undefined,
      errorCode: row.error_code,
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  latest(owner: string, conversationId: string) {
    const row = this.db
      .prepare(
        "SELECT id FROM agent_executions WHERE owner_id=? AND conversation_id=? ORDER BY start_order DESC,rowid DESC LIMIT 1",
      )
      .get(owner, conversationId);
    return row ? this.detail(owner, String(row.id)) : undefined;
  }

  resume(owner: string, id: string) {
    const row = this.row(owner, id);
    if (row.status === "running")
      throw new AppError(
        409,
        "EXECUTION_BUSY",
        "执行尚未结束，请停止或稍后再查询",
      );
    return {
      ...this.detail(owner, id),
      answer: row.answer,
      baseRevision: row.base_revision,
      request: JSON.parse(row.request) as TutoringChatRequest,
    };
  }

  assertUnusedId(id: string): void {
    if (this.db.prepare("SELECT 1 FROM agent_executions WHERE id=?").get(id))
      throw new AppError(409, "EXECUTION_ID_IN_USE", "执行编号已使用");
  }

  start(
    owner: string,
    conversationId: string,
    request: TutoringChatRequest,
    revision: number,
    resumeId?: string,
    clientId?: string,
  ): string {
    if (this.closing)
      throw new AppError(503, "SERVICE_STOPPING", "服务正在停止");
    const order = Number(
      this.db
        .prepare(
          "SELECT COALESCE(MAX(start_order),0)+1 AS n FROM agent_executions WHERE conversation_id=?",
        )
        .get(conversationId)!.n,
    );
    if (resumeId) {
      const row = this.row(owner, resumeId);
      if (
        row.conversation_id !== conversationId ||
        row.base_revision !== revision ||
        row.status === "completed"
      )
        throw new AppError(
          409,
          "EXECUTION_CONTEXT_MISMATCH",
          "对话已更新，不能恢复这次执行",
        );
      const changed = this.db
        .prepare(
          "UPDATE agent_executions SET status='running',answer='',error_code=NULL,process_key=?,updated_at=?,start_order=? WHERE id=? AND owner_id=? AND status NOT IN ('running','completed')",
        )
        .run(processKey, Date.now(), order, resumeId, owner);
      if (changed.changes !== 1)
        throw new AppError(409, "EXECUTION_BUSY", "执行状态已改变，请重新查询");
      return resumeId;
    }
    // Preparation may have awaited image I/O since the early duplicate check.
    if (clientId) this.assertUnusedId(clientId);
    const id = clientId ?? randomUUID();
    this.db
      .prepare(
        "INSERT INTO agent_executions(id,owner_id,conversation_id,status,request,base_revision,process_key,updated_at,start_order) VALUES(?,?,?,'running',?,?,?,?,?)",
      )
      .run(
        id,
        owner,
        conversationId,
        JSON.stringify({ ...request, conversationId }),
        revision,
        processKey,
        Date.now(),
        order,
      );
    return id;
  }

  register(owner: string, id: string, abort: () => void) {
    if (this.row(owner, id).status !== "running") abort();
    else {
      let release!: () => void;
      const done = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.active.set(id, { abort, done, release, reasoning: { text: "" } });
    }
  }

  markRetry(id: string) {
    const active = this.active.get(id);
    if (active) active.retrying = true;
  }

  appendReasoning(id: string, text: string) {
    const active = this.active.get(id);
    if (active) active.reasoning.text += text;
  }

  snapshot(owner: string, id: string) {
    const row = this.db
      .prepare(
        "SELECT e.conversation_id, e.status, e.answer, e.error_code FROM agent_executions e JOIN agent_conversations c ON c.id=e.conversation_id WHERE e.id=? AND e.owner_id=? AND c.deleted_at IS NULL",
      )
      .get(id, owner) as
      | Pick<
          ExecutionRow,
          "conversation_id" | "status" | "answer" | "error_code"
        >
      | undefined;
    if (!row) throw new AppError(404, "EXECUTION_NOT_FOUND", "执行不存在");
    return {
      conversationId: row.conversation_id,
      executionId: id,
      status: row.status,
      answer: row.answer,
      reasoning:
        row.status === "running" ? this.active.get(id)?.reasoning : undefined,
      errorCode: row.error_code,
      retrying:
        row.status === "running" &&
        !row.answer &&
        this.active.get(id)?.retrying === true,
    };
  }

  progress(owner: string, id: string, answer: string) {
    assertAnswerSize(answer);
    this.db
      .prepare(
        "UPDATE agent_executions SET answer=?,updated_at=? WHERE id=? AND owner_id=? AND status='running'",
      )
      .run(answer, Date.now(), id, owner);
  }

  complete(owner: string, id: string, answer: string) {
    assertAnswerSize(answer);
    const result = this.db
      .prepare(
        "UPDATE agent_executions SET status='completed',answer=?,error_code=NULL,updated_at=? WHERE id=? AND owner_id=? AND status='running'",
      )
      .run(answer, Date.now(), id, owner);
    if (result.changes !== 1)
      throw new AppError(
        409,
        "EXECUTION_STATE_CHANGED",
        "执行已停止，本轮未保存",
      );
  }

  fail(owner: string, id: string, code: string) {
    this.db
      .prepare(
        "UPDATE agent_executions SET status=?,error_code=?,updated_at=? WHERE id=? AND owner_id=? AND status='running'",
      )
      .run(
        code === "EXECUTION_INTERRUPTED" ? "interrupted" : "failed",
        code,
        Date.now(),
        id,
        owner,
      );
  }

  cancel(owner: string, id: string) {
    const row = this.row(owner, id);
    if (row.status === "running" || row.status === "interrupted") {
      this.db
        .prepare(
          "UPDATE agent_executions SET status='cancelled',error_code='REQUEST_CANCELLED',updated_at=? WHERE id=? AND owner_id=? AND status IN ('running','interrupted')",
        )
        .run(Date.now(), id, owner);
      this.active.get(id)?.abort();
    }
    return this.detail(owner, id);
  }

  release(id: string): void {
    this.active.get(id)?.release();
    this.active.delete(id);
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const pending = [...this.active.values()];
    for (const execution of pending) execution.abort();
    await Promise.all(pending.map((execution) => execution.done));
  }
}
