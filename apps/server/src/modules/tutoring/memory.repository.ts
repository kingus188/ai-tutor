import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "../../http/errors";
import type { MemoryEdit, MemoryPlan, TutorMemory } from "./memory.schema";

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
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_memories (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, content TEXT NOT NULL, kind TEXT NOT NULL,
      provenance TEXT NOT NULL DEFAULT 'conversation', status TEXT NOT NULL DEFAULT 'active',
      source_conversation_id TEXT REFERENCES agent_conversations(id) ON DELETE CASCADE,
      source_position INTEGER, source_quote TEXT, version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_memories_owner ON agent_memories(owner_id,status,updated_at);
    CREATE TABLE IF NOT EXISTS agent_memory_sources (
      owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
      position INTEGER NOT NULL, processed_at INTEGER NOT NULL,
      PRIMARY KEY(owner_id,conversation_id,position)
    );
    CREATE TABLE IF NOT EXISTS agent_memory_revisions (owner_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS agent_memory_manual_change AFTER UPDATE ON agent_memories
    WHEN NEW.provenance='user-correction' OR NEW.status='deleted'
    BEGIN
      INSERT INTO agent_memory_revisions(owner_id,revision) VALUES(NEW.owner_id,1)
      ON CONFLICT(owner_id) DO UPDATE SET revision=revision+1;
    END;`);
  }

  source(
    owner: string,
    conversationId: string,
    position?: number,
  ): MemorySource {
    const conversation = this.db
      .prepare(
        "SELECT 1 FROM agent_conversations WHERE id=? AND owner_id=? AND deleted_at IS NULL",
      )
      .get(conversationId, owner);
    if (!conversation)
      throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在");
    const start =
      position ??
      Number(
        this.db
          .prepare(
            "SELECT COALESCE(MAX(position),-1)-1 AS n FROM agent_messages WHERE conversation_id=?",
          )
          .get(conversationId)!.n,
      );
    const messages = this.db
      .prepare(
        "SELECT role,content FROM agent_messages WHERE conversation_id=? AND position IN (?,?) ORDER BY position",
      )
      .all(conversationId, start, start + 1);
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
      userText: String(messages[0].content),
      answer: String(messages[1].content),
    };
  }

  processed(owner: string, source: MemorySource): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM agent_memory_sources WHERE owner_id=? AND conversation_id=? AND position=?",
      )
      .get(owner, source.conversationId, source.position);
  }

  // Conversation memories outlive their source only while the quoted user message still exists.
  invalidateDetached(owner: string): void {
    this.db
      .prepare(
        `UPDATE agent_memories SET status='invalid',version=version+1,updated_at=?
      WHERE owner_id=? AND status='active' AND provenance='conversation' AND NOT EXISTS (
        SELECT 1 FROM agent_messages m JOIN agent_conversations c ON c.id=m.conversation_id
        WHERE c.owner_id=agent_memories.owner_id AND c.deleted_at IS NULL AND m.conversation_id=source_conversation_id
        AND m.position=source_position AND m.role='user' AND instr(m.content,source_quote)>0
      )`,
      )
      .run(Date.now(), owner);
  }

  list(owner: string): TutorMemory[] {
    this.invalidateDetached(owner);
    return this.db
      .prepare(
        "SELECT * FROM agent_memories WHERE owner_id=? AND status='active' ORDER BY updated_at DESC,rowid DESC LIMIT 50",
      )
      .all(owner)
      .map((row) => ({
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
        sourceQuote:
          row.source_quote === null ? null : String(row.source_quote),
        version: Number(row.version),
        updatedAt: new Date(Number(row.updated_at)).toISOString(),
      }));
  }

  snapshot(owner: string): MemorySnapshot {
    return {
      items: this.list(owner),
      manualRevision: this.manualRevision(owner),
    };
  }

  private manualRevision(owner: string): number {
    return Number(
      this.db
        .prepare("SELECT revision FROM agent_memory_revisions WHERE owner_id=?")
        .get(owner)?.revision ?? 0,
    );
  }

  assertCurrent(owner: string, snapshot: MemorySnapshot): void {
    const active = this.list(owner);
    if (
      this.manualRevision(owner) !== snapshot.manualRevision ||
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

  apply(
    owner: string,
    source: MemorySource,
    plan: MemoryPlan,
    snapshot: MemorySnapshot,
  ): "updated" | "unchanged" {
    if (this.processed(owner, source)) return "unchanged";
    this.assertCurrent(owner, snapshot);
    const current = this.source(owner, source.conversationId, source.position);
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
    let changed = false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.processed(owner, source)) {
        this.db.exec("COMMIT");
        return "unchanged";
      }
      const ordered = [...plan].sort(
        (a, b) =>
          Number(b.action === "invalidate") - Number(a.action === "invalidate"),
      );
      for (const operation of ordered) {
        if (operation.action === "add") {
          if (
            this.db
              .prepare(
                "SELECT 1 FROM agent_memories WHERE owner_id=? AND status='active' AND content=?",
              )
              .get(owner, operation.content)
          )
            continue;
          if (
            Number(
              this.db
                .prepare(
                  "SELECT count(*) AS n FROM agent_memories WHERE owner_id=? AND status='active'",
                )
                .get(owner)!.n,
            ) >= 50
          )
            throw new AppError(
              409,
              "MEMORY_LIMIT",
              "辅导记忆已满，请先整理已有记忆",
            );
          this.db
            .prepare(
              "INSERT INTO agent_memories(id,owner_id,content,kind,source_conversation_id,source_position,source_quote,updated_at) VALUES(?,?,?,?,?,?,?,?)",
            )
            .run(
              randomUUID(),
              owner,
              operation.content,
              operation.kind,
              source.conversationId,
              source.position,
              operation.sourceQuote,
              Date.now(),
            );
        } else {
          const result =
            operation.action === "invalidate"
              ? this.db
                  .prepare(
                    "UPDATE agent_memories SET status='invalid',version=version+1,updated_at=? WHERE id=? AND owner_id=? AND status='active' AND version=? AND provenance='conversation'",
                  )
                  .run(Date.now(), operation.id, owner, operation.version)
              : this.db
                  .prepare(
                    "UPDATE agent_memories SET content=?,kind=?,source_conversation_id=?,source_position=?,source_quote=?,version=version+1,updated_at=? WHERE id=? AND owner_id=? AND status='active' AND version=? AND provenance='conversation'",
                  )
                  .run(
                    operation.content,
                    operation.kind,
                    source.conversationId,
                    source.position,
                    operation.sourceQuote,
                    Date.now(),
                    operation.id,
                    owner,
                    operation.version,
                  );
          if (result.changes !== 1)
            throw new AppError(
              409,
              "MEMORY_CHANGED",
              "记忆已变更，自动更新已取消",
            );
        }
        changed = true;
      }
      this.db
        .prepare(
          "INSERT INTO agent_memory_sources(owner_id,conversation_id,position,processed_at) VALUES(?,?,?,?)",
        )
        .run(owner, source.conversationId, source.position, Date.now());
      this.db.exec("COMMIT");
      return changed ? "updated" : "unchanged";
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  correct(owner: string, id: string, edit: MemoryEdit): TutorMemory {
    const result = this.db
      .prepare(
        "UPDATE agent_memories SET content=?,kind=?,provenance='user-correction',source_conversation_id=NULL,source_position=NULL,source_quote=NULL,version=version+1,updated_at=? WHERE id=? AND owner_id=? AND status='active' AND version=?",
      )
      .run(edit.content, edit.kind, Date.now(), id, owner, edit.version);
    if (!result.changes) this.conflict(owner, id);
    return this.list(owner).find((item) => item.id === id)!;
  }

  remove(owner: string, id: string, version: number) {
    const result = this.db
      .prepare(
        "UPDATE agent_memories SET status='deleted',content='',source_conversation_id=NULL,source_position=NULL,source_quote=NULL,version=version+1,updated_at=? WHERE id=? AND owner_id=? AND status='active' AND version=?",
      )
      .run(Date.now(), id, owner, version);
    if (!result.changes) this.conflict(owner, id);
  }

  private conflict(owner: string, id: string): never {
    if (
      !this.db
        .prepare(
          "SELECT 1 FROM agent_memories WHERE id=? AND owner_id=? AND status='active'",
        )
        .get(id, owner)
    )
      throw new AppError(404, "MEMORY_NOT_FOUND", "记忆不存在");
    throw new AppError(409, "MEMORY_CHANGED", "记忆已变更，请刷新后再操作");
  }
}
