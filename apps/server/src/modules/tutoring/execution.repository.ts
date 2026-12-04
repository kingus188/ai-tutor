import { randomUUID } from "node:crypto";
import type { Database, Queryable } from "../../infra/db/database";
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
  start_order: number;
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
      /** start_order of this run; checkpoints of an earlier run never land on a resumed one. */
      run?: number;
      reasoning: { text: string };
      abort: () => void;
      done: Promise<void>;
      release: () => void;
    }
  >();
  private closing = false;
  private readonly starting = new Set<Promise<string>>();
  private readonly checkpoints = new Map<
    string,
    { next?: string; done: Promise<void> }
  >();

  constructor(private readonly db: Database) {}

  /** This service has one Node writer; both HTTP listeners share this repository. */
  async init(): Promise<void> {
    await this.db.run(
      "UPDATE agent_executions SET status='interrupted',error_code='PROCESS_INTERRUPTED' WHERE status='running' AND process_key<>$1",
      [processKey],
    );
  }

  private async row(
    owner: string,
    id: string,
    q: Queryable = this.db,
  ): Promise<ExecutionRow> {
    const row = await q.one<ExecutionRow>(
      "SELECT e.* FROM agent_executions e JOIN agent_conversations c ON c.id=e.conversation_id WHERE e.id=$1 AND e.owner_id=$2 AND c.deleted_at IS NULL",
      [id, owner],
    );
    if (!row) throw new AppError(404, "EXECUTION_NOT_FOUND", "执行不存在");
    return row;
  }

  private view(row: ExecutionRow) {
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

  async detail(owner: string, id: string) {
    return this.view(await this.row(owner, id));
  }

  async latest(owner: string, conversationId: string) {
    const row = await this.db.one<{ id: string }>(
      "SELECT id FROM agent_executions WHERE owner_id=$1 AND conversation_id=$2 ORDER BY start_order DESC,seq DESC LIMIT 1",
      [owner, conversationId],
    );
    return row ? this.detail(owner, row.id) : undefined;
  }

  async resume(owner: string, id: string) {
    const row = await this.row(owner, id);
    if (row.status === "running")
      throw new AppError(
        409,
        "EXECUTION_BUSY",
        "执行尚未结束，请停止或稍后再查询",
      );
    return {
      ...this.view(row),
      answer: row.answer,
      baseRevision: row.base_revision,
      request: JSON.parse(row.request) as TutoringChatRequest,
    };
  }

  async assertUnusedId(id: string, q: Queryable = this.db): Promise<void> {
    if (await q.one("SELECT 1 FROM agent_executions WHERE id=$1", [id]))
      throw new AppError(409, "EXECUTION_ID_IN_USE", "执行编号已使用");
  }

  start(
    owner: string,
    conversationId: string,
    request: TutoringChatRequest,
    revision: number,
    resumeId?: string,
    clientId?: string,
  ): Promise<string> {
    if (this.closing)
      throw new AppError(503, "SERVICE_STOPPING", "服务正在停止");
    const started = this.db.transaction(async (tx) => {
      const order = Number(
        (await tx.one<{ n: number }>(
          "SELECT COALESCE(MAX(start_order),0)+1 AS n FROM agent_executions WHERE conversation_id=$1",
          [conversationId],
        ))!.n,
      );
      if (resumeId) {
        const row = await this.row(owner, resumeId, tx);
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
        const changed = await tx.run(
          "UPDATE agent_executions SET status='running',answer='',error_code=NULL,process_key=$1,updated_at=$2,start_order=$3 WHERE id=$4 AND owner_id=$5 AND status NOT IN ('running','completed')",
          [processKey, Date.now(), order, resumeId, owner],
        );
        if (changed !== 1)
          throw new AppError(
            409,
            "EXECUTION_BUSY",
            "执行状态已改变，请重新查询",
          );
        return resumeId;
      }
      // Preparation may have awaited image I/O since the early duplicate check.
      if (clientId) await this.assertUnusedId(clientId, tx);
      const id = clientId ?? randomUUID();
      await tx.run(
        "INSERT INTO agent_executions(id,owner_id,conversation_id,status,request,base_revision,process_key,updated_at,start_order) VALUES($1,$2,$3,'running',$4,$5,$6,$7,$8)",
        [
          id,
          owner,
          conversationId,
          JSON.stringify({ ...request, conversationId }),
          revision,
          processKey,
          Date.now(),
          order,
        ],
      );
      return id;
    });
    this.starting.add(started);
    void started.catch(() => {}).finally(() => this.starting.delete(started));
    return started;
  }

  async register(owner: string, id: string, abort: () => void) {
    // A turn that started while the service was stopping is refused: shutdown has
    // already taken its list of executions to stop.
    if (this.closing)
      throw new AppError(503, "SERVICE_STOPPING", "服务正在停止");
    // Register before reading, so a concurrent stop either finds this entry or
    // has already changed the status this read observes.
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entry: {
      abort: () => void;
      done: Promise<void>;
      release: () => void;
      reasoning: { text: string };
      run?: number;
    } = { abort, done, release, reasoning: { text: "" } };
    this.active.set(id, entry);
    const row = await this.row(owner, id);
    entry.run = row.start_order;
    if (row.status !== "running") abort();
  }

  markRetry(id: string) {
    const active = this.active.get(id);
    if (active) active.retrying = true;
  }

  appendReasoning(id: string, text: string) {
    const active = this.active.get(id);
    if (active) active.reasoning.text += text;
  }

  async snapshot(owner: string, id: string) {
    const row = await this.db.one<
      Pick<ExecutionRow, "conversation_id" | "status" | "answer" | "error_code">
    >(
      "SELECT e.conversation_id, e.status, e.answer, e.error_code FROM agent_executions e JOIN agent_conversations c ON c.id=e.conversation_id WHERE e.id=$1 AND e.owner_id=$2 AND c.deleted_at IS NULL",
      [id, owner],
    );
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

  /**
   * Checkpoint the partial answer. The size check is synchronous; the write runs in
   * the background with at most one statement in flight per execution, and newer text
   * replaces text still waiting, so streaming never waits for the database.
   */
  progress(owner: string, id: string, answer: string): void {
    assertAnswerSize(answer);
    const run = this.active.get(id)?.run;
    if (run === undefined) return;
    const pending = this.checkpoints.get(id);
    if (pending) {
      pending.next = answer;
      return;
    }
    const state: { next?: string; done: Promise<void> } = {
      done: Promise.resolve(),
    };
    this.checkpoints.set(id, state);
    state.done = (async () => {
      let current: string | undefined = answer;
      try {
        while (current !== undefined) {
          // Also after a stop or failure, so the partial answer stays current; never
          // over a completed answer or a later (resumed) run.
          await this.db.run(
            "UPDATE agent_executions SET answer=$1,updated_at=$2 WHERE id=$3 AND owner_id=$4 AND start_order=$5 AND status<>'completed'",
            [current, Date.now(), id, owner, run],
          );
          current = state.next;
          state.next = undefined;
        }
      } catch (error) {
        console.error("tutoring execution: checkpoint failed", error);
      } finally {
        this.checkpoints.delete(id);
      }
    })();
  }

  /** Wait for the execution's checkpoint writes (tests, shutdown). */
  async settled(id?: string): Promise<void> {
    const pending = id
      ? [this.checkpoints.get(id)]
      : [...this.checkpoints.values()];
    await Promise.all(pending.map((state) => state?.done));
  }

  /** Runs inside the history transaction, so history and completion commit together. */
  async complete(tx: Queryable, owner: string, id: string, answer: string) {
    assertAnswerSize(answer);
    const changed = await tx.run(
      "UPDATE agent_executions SET status='completed',answer=$1,error_code=NULL,updated_at=$2 WHERE id=$3 AND owner_id=$4 AND status='running'",
      [answer, Date.now(), id, owner],
    );
    if (changed !== 1)
      throw new AppError(
        409,
        "EXECUTION_STATE_CHANGED",
        "执行已停止，本轮未保存",
      );
  }

  async fail(owner: string, id: string, code: string) {
    // The stream has ended: let its last checkpoint land before the status changes.
    await this.settled(id);
    await this.db.run(
      "UPDATE agent_executions SET status=$1,error_code=$2,updated_at=$3 WHERE id=$4 AND owner_id=$5 AND status='running'",
      [
        code === "EXECUTION_INTERRUPTED" ? "interrupted" : "failed",
        code,
        Date.now(),
        id,
        owner,
      ],
    );
  }

  async cancel(owner: string, id: string) {
    const row = await this.row(owner, id);
    if (row.status === "running" || row.status === "interrupted") {
      // Abort only if this stop won: a completion that committed first keeps its answer.
      const changed = await this.db.run(
        "UPDATE agent_executions SET status='cancelled',error_code='REQUEST_CANCELLED',updated_at=$1 WHERE id=$2 AND owner_id=$3 AND status IN ('running','interrupted')",
        [Date.now(), id, owner],
      );
      if (changed === 1) this.active.get(id)?.abort();
    }
    return this.detail(owner, id);
  }

  release(id: string): void {
    this.active.get(id)?.release();
    this.active.delete(id);
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    // Starts already in their transaction finish first; their register then refuses.
    await Promise.allSettled([...this.starting]);
    const pending = [...this.active.values()];
    for (const execution of pending) execution.abort();
    await Promise.all(pending.map((execution) => execution.done));
    await this.settled();
  }
}
