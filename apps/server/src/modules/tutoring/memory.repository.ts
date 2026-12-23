import { randomUUID } from "node:crypto";
import type { Database, Queryable } from "../../infra/db/database";
import { AppError } from "../../http/errors";
import type { MemoryEdit, MemoryPlan, TutorMemory } from "./memory.schema";

// Active memories kept per owner; the listing and the write guard share it.
const MAX_ACTIVE_MEMORIES = 50;

export interface MemorySource {
  conversationId: string;
  position: number;
  userText: string;
  answer: string;
}
export interface MemorySnapshot {
  items: TutorMemory[];
  manualRevision: number;
}
export class MemoryRepository {
  constructor(private readonly db: Database) {}

  async source(
    owner: string,
    conversationId: string,
    position?: number,
    q: Queryable = this.db,
  ): Promise<MemorySource> {
    const conversation = await q.one(
      "SELECT 1 FROM agent_conversations WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL",
      [conversationId, owner],
    );
    if (!conversation)
      throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在");
    const start =
      position ??
      Number(
        (await q.one<{ n: number }>(
          "SELECT COALESCE(MAX(position),-1)-1 AS n FROM agent_messages WHERE conversation_id=$1",
          [conversationId],
        ))!.n,
      );
    const messages = await q.query<{ role: string; content: string }>(
      "SELECT role,content FROM agent_messages WHERE conversation_id=$1 AND position IN ($2,$3) ORDER BY position",
      [conversationId, start, start + 1],
    );
    if (
      messages.length !== 2 ||
      messages[0].role !== "user" ||
      messages[1].role !== "assistant"
    )
      throw new AppError(
        409,
        "MEMORY_SOURCE_INCOMPLETE",
        "尚无可用于记忆的完整回合",
      );
    return {
      conversationId,
      position: start,
      userText: messages[0].content,
      answer: messages[1].content,
    };
  }

  async processed(
    owner: string,
    source: MemorySource,
    q: Queryable = this.db,
  ): Promise<boolean> {
    return !!(await q.one(
      "SELECT 1 FROM agent_memory_sources WHERE owner_id=$1 AND conversation_id=$2 AND position=$3",
      [owner, source.conversationId, source.position],
    ));
  }

  // Conversation memories outlive their source only while the quoted user message still exists.
  private async invalidateDetached(
    owner: string,
    q?: Queryable,
  ): Promise<void> {
    // Without a caller's transaction, still through the queue: never concurrent with
    // another memory write.
    if (!q)
      return this.db.transaction((tx) => this.invalidateDetached(owner, tx));
    await q.run(
      `UPDATE agent_memories SET status='invalid',version=version+1,updated_at=$1
      WHERE owner_id=$2 AND status='active' AND provenance='conversation' AND NOT EXISTS (
        SELECT 1 FROM agent_messages m JOIN agent_conversations c ON c.id=m.conversation_id
        WHERE c.owner_id=agent_memories.owner_id AND c.deleted_at IS NULL AND m.conversation_id=agent_memories.source_conversation_id
        AND m.position=agent_memories.source_position AND m.role='user' AND strpos(m.content,agent_memories.source_quote)>0
      )`,
      [Date.now(), owner],
    );
  }

  async list(owner: string, tx?: Queryable): Promise<TutorMemory[]> {
    await this.invalidateDetached(owner, tx);
    const q = tx ?? this.db;
    return (
      await q.query<Record<string, unknown>>(
        `SELECT * FROM agent_memories WHERE owner_id=$1 AND status='active' ORDER BY updated_at DESC,seq DESC LIMIT ${MAX_ACTIVE_MEMORIES}`,
        [owner],
      )
    ).map((row) => ({
      id: String(row.id),
      content: String(row.content),
      kind: row.kind as TutorMemory["kind"],
      provenance: row.provenance as TutorMemory["provenance"],
      sourceConversationId:
        row.source_conversation_id === null
          ? null
          : String(row.source_conversation_id),
      sourcePosition:
        row.source_position === null ? null : Number(row.source_position),
      sourceQuote: row.source_quote === null ? null : String(row.source_quote),
      version: Number(row.version),
      updatedAt: new Date(Number(row.updated_at)).toISOString(),
    }));
  }

  async snapshot(owner: string): Promise<MemorySnapshot> {
    return this.db.transaction(async (tx) => ({
      items: await this.list(owner, tx),
      manualRevision: await this.manualRevision(owner, tx),
    }));
  }

  private async manualRevision(owner: string, q: Queryable): Promise<number> {
    return Number(
      (
        await q.one<{ revision: number }>(
          "SELECT revision FROM agent_memory_revisions WHERE owner_id=$1",
          [owner],
        )
      )?.revision ?? 0,
    );
  }

  async assertCurrent(
    owner: string,
    snapshot: MemorySnapshot,
    tx?: Queryable,
  ): Promise<void> {
    const active = await this.list(owner, tx);
    if (
      (await this.manualRevision(owner, tx ?? this.db)) !==
        snapshot.manualRevision ||
      active.length !== snapshot.items.length ||
      active.some(
        (item) =>
          !snapshot.items.some(
            (original) =>
              original.id === item.id && original.version === item.version,
          ),
      )
    )
      throw new AppError(409, "MEMORY_CHANGED", "记忆已变更，自动更新已取消");
  }

  async apply(
    owner: string,
    source: MemorySource,
    plan: MemoryPlan,
    snapshot: MemorySnapshot,
  ): Promise<"updated" | "unchanged"> {
    if (await this.processed(owner, source)) return "unchanged";
    await this.assertCurrent(owner, snapshot);
    const current = await this.source(
      owner,
      source.conversationId,
      source.position,
    );
    if (
      current.userText !== source.userText ||
      current.answer !== source.answer
    )
      throw new AppError(
        409,
        "MEMORY_SOURCE_CHANGED",
        "来源已变更，记忆未更新",
      );
    const targets = new Set<string>();
    for (const operation of plan) {
      if (!source.userText.includes(operation.sourceQuote))
        throw new AppError(409, "MEMORY_EVIDENCE_INVALID", "记忆缺少有效来源");
      if (operation.action !== "add") {
        const original = snapshot.items.find(
          (item) => item.id === operation.id,
        );
        if (
          targets.has(operation.id) ||
          !original ||
          original.version !== operation.version ||
          original.provenance === "user-correction"
        )
          throw new AppError(409, "MEMORY_CHANGED", "记忆已更正，请重新读取");
        targets.add(operation.id);
      }
    }
    return this.db.transaction(async (tx) => {
      if (await this.processed(owner, source, tx)) return "unchanged";
      // Re-check inside the serialized transaction: nothing may change between check and write.
      await this.assertCurrent(owner, snapshot, tx);
      let changed = false;
      const ordered = [...plan].sort(
        (a, b) =>
          Number(b.action === "invalidate") - Number(a.action === "invalidate"),
      );
      for (const operation of ordered) {
        if (operation.action === "add") {
          if (
            await tx.one(
              "SELECT 1 FROM agent_memories WHERE owner_id=$1 AND status='active' AND content=$2",
              [owner, operation.content],
            )
          )
            continue;
          const count = await tx.one<{ n: number }>(
            "SELECT count(*) AS n FROM agent_memories WHERE owner_id=$1 AND status='active'",
            [owner],
          );
          if (Number(count!.n) >= MAX_ACTIVE_MEMORIES)
            throw new AppError(
              409,
              "MEMORY_LIMIT",
              "辅导记忆已满，请先整理已有记忆",
            );
          await tx.run(
            "INSERT INTO agent_memories(id,owner_id,content,kind,source_conversation_id,source_position,source_quote,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
            [
              randomUUID(),
              owner,
              operation.content,
              operation.kind,
              source.conversationId,
              source.position,
              operation.sourceQuote,
              Date.now(),
            ],
          );
        } else {
          const result =
            operation.action === "invalidate"
              ? await tx.run(
                  "UPDATE agent_memories SET status='invalid',version=version+1,updated_at=$1 WHERE id=$2 AND owner_id=$3 AND status='active' AND version=$4 AND provenance='conversation'",
                  [Date.now(), operation.id, owner, operation.version],
                )
              : await tx.run(
                  "UPDATE agent_memories SET content=$1,kind=$2,source_conversation_id=$3,source_position=$4,source_quote=$5,version=version+1,updated_at=$6 WHERE id=$7 AND owner_id=$8 AND status='active' AND version=$9 AND provenance='conversation'",
                  [
                    operation.content,
                    operation.kind,
                    source.conversationId,
                    source.position,
                    operation.sourceQuote,
                    Date.now(),
                    operation.id,
                    owner,
                    operation.version,
                  ],
                );
          if (result !== 1)
            throw new AppError(
              409,
              "MEMORY_CHANGED",
              "记忆已变更，自动更新已取消",
            );
        }
        changed = true;
      }
      await tx.run(
        "INSERT INTO agent_memory_sources(owner_id,conversation_id,position,processed_at) VALUES($1,$2,$3,$4)",
        [owner, source.conversationId, source.position, Date.now()],
      );
      return changed ? "updated" : "unchanged";
    });
  }

  async correct(
    owner: string,
    id: string,
    edit: MemoryEdit,
  ): Promise<TutorMemory> {
    // Through the transaction queue, so it never lands inside an automatic update
    // between that update's snapshot check and its writes.
    const changed = await this.db.transaction((tx) =>
      tx.run(
        "UPDATE agent_memories SET content=$1,kind=$2,provenance='user-correction',source_conversation_id=NULL,source_position=NULL,source_quote=NULL,version=version+1,updated_at=$3 WHERE id=$4 AND owner_id=$5 AND status='active' AND version=$6",
        [edit.content, edit.kind, Date.now(), id, owner, edit.version],
      ),
    );
    if (!changed) await this.conflict(owner, id);
    return (await this.list(owner)).find((item) => item.id === id)!;
  }

  async remove(owner: string, id: string, version: number): Promise<void> {
    const changed = await this.db.transaction((tx) =>
      tx.run(
        "UPDATE agent_memories SET status='deleted',content='',source_conversation_id=NULL,source_position=NULL,source_quote=NULL,version=version+1,updated_at=$1 WHERE id=$2 AND owner_id=$3 AND status='active' AND version=$4",
        [Date.now(), id, owner, version],
      ),
    );
    if (!changed) await this.conflict(owner, id);
  }

  private async conflict(owner: string, id: string): Promise<never> {
    if (
      !(await this.db.one(
        "SELECT 1 FROM agent_memories WHERE id=$1 AND owner_id=$2 AND status='active'",
        [id, owner],
      ))
    )
      throw new AppError(404, "MEMORY_NOT_FOUND", "记忆不存在");
    throw new AppError(409, "MEMORY_CHANGED", "记忆已变更，请刷新后再操作");
  }
}
