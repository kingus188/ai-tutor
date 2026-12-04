import { provisionalTitle } from "./conversation-title";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  CHAT_HISTORY_IMAGE_CHARS,
  type ChatMessage,
  type ConversationDetail,
  type ConversationSummary,
  type TutoringChatRequest,
  type StoredChatMessage,
} from "@ai-tutor/shared";
import { tutoringChatRequestSchema } from "@ai-tutor/shared/schemas";
import type { Storage } from "@earendil-works/pi-durable";
import { AppError } from "../../http/errors";
import {
  restoredImage,
  restoreImages,
  sameOriginal,
  type SharedOriginals,
} from "./shared-originals";
import { TutoringStorage } from "./durable-storage";
import { assertAnswerSize, ExecutionRepository } from "./execution.repository";
import { MemoryRepository } from "./memory.repository";
import { QuestionRepository } from "./question.repository";
import {
  questionMetaSchema,
  type QuestionAsset,
  type QuestionMeta,
} from "@ai-tutor/shared/question-meta";

interface ConversationRow {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
  revision: number;
}

export interface ConversationTurn {
  id: string;
  revision: number;
  messages: StoredChatMessage[];
  storage: Storage;
  complete(
    answer: string,
    receipt?: () => void,
    questions?: { meta: QuestionMeta; assets: QuestionAsset[] },
  ): void;
  release(): void;
}

function summary(row: ConversationRow): ConversationSummary {
  return {
    id: row.id,
    title: row.title,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

// Owners come from trusted backends; this store has no account-system dependency.
export class ConversationRepository {
  private readonly active = new Set<string>();
  readonly executions: ExecutionRepository;
  readonly memories: MemoryRepository;
  readonly questions: QuestionRepository;

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_conversations (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS agent_conversations_owner_updated ON agent_conversations(owner_id,updated_at DESC);
      CREATE TABLE IF NOT EXISTS agent_messages (
        conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, role TEXT NOT NULL CHECK(role IN ('user','assistant')),
        content TEXT NOT NULL, image TEXT, PRIMARY KEY(conversation_id,position)
      );
    `);
    // Existing databases keep their history; the additive column defaults to visible.
    if (
      !db
        .prepare("PRAGMA table_info(agent_conversations)")
        .all()
        .some((column) => column.name === "deleted_at")
    )
      db.exec("ALTER TABLE agent_conversations ADD COLUMN deleted_at INTEGER");
    this.executions = new ExecutionRepository(db);
    this.memories = new MemoryRepository(db);
    this.questions = new QuestionRepository(db);
  }

  private row(owner: string, id: string): ConversationRow {
    const row = this.db
      .prepare(
        "SELECT * FROM agent_conversations WHERE id=? AND owner_id=? AND deleted_at IS NULL",
      )
      .get(id, owner) as unknown as ConversationRow | undefined;
    if (!row) throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在");
    return row;
  }

  list(owner: string, includeIncomplete = false): ConversationSummary[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM agent_conversations WHERE owner_id=? AND deleted_at IS NULL AND (revision>0 OR (? AND EXISTS(SELECT 1 FROM agent_executions e WHERE e.conversation_id=agent_conversations.id))) ORDER BY updated_at DESC,id DESC",
      )
      .all(owner, includeIncomplete ? 1 : 0) as unknown as ConversationRow[];
    return rows.map(summary);
  }

  saveFirstTurnTitle(owner: string, id: string, title: string): void {
    this.db
      .prepare(
        "UPDATE agent_conversations SET title=? WHERE id=? AND owner_id=? AND deleted_at IS NULL AND revision>0",
      )
      .run(title, id, owner);
  }

  clear(owner: string): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare(
          "SELECT id FROM agent_conversations WHERE owner_id=? AND deleted_at IS NULL",
        )
        .all(owner);
      if (
        rows.some((row) => this.active.has(String(row.id))) ||
        this.db
          .prepare(
            "SELECT 1 FROM agent_executions e JOIN agent_conversations c ON c.id=e.conversation_id WHERE c.owner_id=? AND c.deleted_at IS NULL AND e.status='running' LIMIT 1",
          )
          .get(owner)
      )
        throw new AppError(
          409,
          "CONVERSATION_BUSY",
          "仍有回答正在生成，请先停止再清除",
        );
      const result = this.db
        .prepare(
          "UPDATE agent_conversations SET deleted_at=? WHERE owner_id=? AND deleted_at IS NULL",
        )
        .run(Date.now(), owner);
      this.memories.invalidateDetached(owner);
      this.db.exec("COMMIT");
      return Number(result.changes);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  detail(owner: string, id: string): ConversationDetail {
    const row = this.row(owner, id);
    const messages = this.db
      .prepare(
        `SELECT m.role,m.content,m.image,m.position,m.meta FROM agent_messages m JOIN agent_conversations c ON c.id=m.conversation_id WHERE c.id=? AND c.owner_id=? ORDER BY m.position`,
      )
      .all(id, owner)
      .map((message) => ({
        role: message.role as ChatMessage["role"],
        content: String(message.content),
        ...(message.image === null ? {} : { image: String(message.image) }),
        ...(message.meta === null
          ? {}
          : {
              position: Number(message.position),
              meta: questionMetaSchema.parse(JSON.parse(String(message.meta))),
            }),
      }));
    return { ...summary(row), messages };
  }

  async beginOperation(
    owner: string,
    request: TutoringChatRequest,
    originals?: SharedOriginals,
  ) {
    if (originals && request.conversationId) {
      // Verify owner and visibility before spending the scoped callback capability.
      await restoreImages(
        this.detail(owner, request.conversationId).messages,
        originals,
      );
      await TutoringStorage.prepareReplay(
        this.db,
        request.conversationId,
        originals,
      );
    }
    const turn = this.begin(owner, request, originals);
    try {
      if (originals)
        for (const message of turn.messages) {
          if (message.image) {
            await originals.register(message.image);
            message.image = originals.modelImage(message.image);
          }
        }
      return turn;
    } catch (error) {
      turn.release();
      throw error;
    }
  }

  begin(
    owner: string,
    request: TutoringChatRequest,
    originals?: SharedOriginals,
  ): ConversationTurn {
    const id =
      request.conversationId ?? originals?.conversationId ?? randomUUID();
    if (request.conversationId) this.row(owner, id);
    if (this.active.has(id))
      throw new AppError(
        409,
        "CONVERSATION_BUSY",
        "这段对话正在回答中，请稍后重试",
      );
    if (!request.conversationId) {
      const title = provisionalTitle(request.messages);
      const now = Date.now();
      // Empty first-turn shells remain retryable but never appear in history lists.
      this.db
        .prepare(
          "INSERT INTO agent_conversations(id,owner_id,title,created_at,updated_at) VALUES(?,?,?,?,?)",
        )
        .run(id, owner, title, now, now);
    }
    const row = this.row(owner, id);
    const persisted = this.detail(owner, id).messages.map((message) =>
      message.image
        ? { ...message, image: restoredImage(message.image, originals) }
        : message,
    );
    let incoming = request.messages;
    if (persisted.length) {
      if (incoming.length > (request.turnSize ?? 1)) {
        const matches =
          incoming.length > persisted.length &&
          persisted.every((message, index) => {
            const sent = incoming[index];
            return (
              sent?.role === message.role &&
              sent.content === message.content &&
              (originals
                ? sameOriginal(sent.image, message.image)
                : sent.image === message.image)
            );
          });
        if (!matches)
          throw new AppError(
            409,
            "CONVERSATION_CONTEXT_MISMATCH",
            "对话已更新，请重新加载后重试",
          );
        incoming = incoming.slice(persisted.length);
      }
      if (
        incoming.length !== (request.turnSize ?? 1) ||
        incoming.some((message) => message.role !== "user")
      )
        throw new AppError(400, "INVALID_REQUEST", "请只发送本轮用户消息");
    }
    const messages = [...persisted, ...incoming];
    if (!tutoringChatRequestSchema.safeParse({ ...request, messages }).success)
      throw new AppError(
        400,
        "INVALID_REQUEST",
        "对话历史超出限制，请开启新对话",
      );
    const imageChars = messages.reduce(
      (size, message) => size + (message.image?.length ?? 0),
      0,
    );
    if (imageChars > CHAT_HISTORY_IMAGE_CHARS)
      throw new AppError(
        413,
        "HISTORY_IMAGES_FULL",
        "本题图片已满，请开始新题上传更多图片",
      );
    const storage = new TutoringStorage(this.db, id, originals);
    this.active.add(id);
    let released = false;
    return {
      id,
      revision: row.revision,
      messages,
      storage,
      complete: (answer, receipt, questions) => {
        if (released) throw new Error("Conversation turn has already ended");
        assertAnswerSize(answer);
        this.db.exec("BEGIN IMMEDIATE");
        try {
          const changed = this.db
            .prepare(
              "UPDATE agent_conversations SET revision=revision+1,updated_at=? WHERE id=? AND owner_id=? AND revision=? AND deleted_at IS NULL",
            )
            .run(
              Math.max(Date.now(), row.updated_at + 1),
              id,
              owner,
              row.revision,
            );
          if (changed.changes !== 1)
            throw new AppError(
              409,
              "CONVERSATION_CONTEXT_MISMATCH",
              "对话已更新，本轮未保存，请重新加载后重试",
            );
          const insert = this.db.prepare(
            "INSERT INTO agent_messages(conversation_id,position,role,content,image) VALUES(?,?,?,?,?)",
          );
          const appended: ChatMessage[] = [
            ...incoming,
            { role: "assistant", content: answer },
          ];
          for (const [index, message] of appended.entries())
            insert.run(
              id,
              persisted.length + index,
              message.role,
              message.content,
              message.image
                ? (originals?.stored(message.image) ?? message.image)
                : null,
            );
          if (questions)
            this.questions.commit(
              owner,
              id,
              messages.map((message) => message.role).lastIndexOf("user"),
              questions.meta,
              questions.assets,
              originals,
            );
          receipt?.();
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      },
      // Idempotent: a committed turn unlocks early, and its final cleanup must not
      // remove the lock of a follow-up turn that has since started.
      release: () => {
        if (released) return;
        released = true;
        this.active.delete(id);
      },
    };
  }
}
