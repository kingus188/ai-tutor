import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  ChatMessage,
  ConversationDetail,
  ConversationSummary,
  TutoringChatRequest,
} from "@ai-tutor/shared";
import { AppError } from "../../http/errors";
import type { Storage } from "@earendil-works/pi-durable";
import { TutoringStorage } from "./durable-storage";

interface ConversationRow {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
  revision: number;
}

export interface ConversationTurn {
  id: string;
  messages: ChatMessage[];
  storage: Storage;
  complete(answer: string): void;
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

// Owns tutoring tables only; the application supplies the existing auth database.
export class ConversationRepository {
  private readonly active = new Set<string>();
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tutoring_conversations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
        title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS tutoring_conversations_user_updated ON tutoring_conversations(user_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS tutoring_messages (
        conversation_id TEXT NOT NULL REFERENCES tutoring_conversations(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        content TEXT NOT NULL, image TEXT, PRIMARY KEY(conversation_id, position)
      );
    `);
  }
  private row(userId: string, id: string): ConversationRow {
    const row = this.db
      .prepare("SELECT * FROM tutoring_conversations WHERE id=? AND user_id=?")
      .get(id, userId) as unknown as ConversationRow | undefined;
    if (!row) throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在");
    return row;
  }
  list(userId: string): ConversationSummary[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM tutoring_conversations WHERE user_id=? AND revision>0 ORDER BY updated_at DESC, id DESC",
      )
      .all(userId) as unknown as ConversationRow[];
    return rows.map(summary);
  }
  detail(userId: string, id: string): ConversationDetail {
    const row = this.row(userId, id);
    const messages = this.db
      .prepare(
        `SELECT m.role,m.content,m.image FROM tutoring_messages m JOIN tutoring_conversations c ON c.id=m.conversation_id WHERE c.id=? AND c.user_id=? ORDER BY m.position`,
      )
      .all(id, userId)
      .map((message) => ({
        role: message.role as ChatMessage["role"],
        content: String(message.content),
        ...(message.image === null ? {} : { image: String(message.image) }),
      }));
    return { ...summary(row), messages };
  }
  begin(userId: string, request: TutoringChatRequest): ConversationTurn {
    const id = request.conversationId ?? randomUUID();
    if (request.conversationId) this.row(userId, id);
    if (this.active.has(id))
      throw new AppError(
        409,
        "CONVERSATION_BUSY",
        "这段对话正在回答中，请稍后重试",
      );
    if (!request.conversationId) {
      const first = request.messages.find((m) => m.role === "user");
      const title = Array.from(
        first?.content.trim().replace(/\s+/g, " ") ||
          (first?.image ? "图片提问" : "新对话"),
      )
        .slice(0, 80)
        .join("");
      const now = Date.now();
      // Empty shells allow retries after a failed first turn and stay out of history.
      this.db
        .prepare(
          "INSERT INTO tutoring_conversations(id,user_id,title,created_at,updated_at) VALUES (?,?,?,?,?)",
        )
        .run(id, userId, title, now, now);
    }
    const row = this.row(userId, id);
    const persisted = this.detail(userId, id).messages;
    let incoming = request.messages;
    if (persisted.length) {
      // Legacy clients can resend the exact persisted prefix, never replace it.
      if (incoming.length > 1) {
        const prefixMatches =
          incoming.length > persisted.length &&
          persisted.every((message, index) => {
            const sent = incoming[index];
            return (
              sent?.role === message.role &&
              sent.content === message.content &&
              sent.image === message.image
            );
          });
        if (!prefixMatches)
          throw new AppError(
            409,
            "CONVERSATION_CONTEXT_MISMATCH",
            "对话已更新，请重新加载后重试",
          );
        incoming = incoming.slice(persisted.length);
      }
      if (incoming.length !== 1 || incoming[0].role !== "user")
        throw new AppError(400, "INVALID_REQUEST", "请只发送本轮学生消息");
    }
    const messages = [...persisted, ...incoming];
    if (messages.length > 80)
      throw new AppError(
        400,
        "INVALID_REQUEST",
        "这道题聊得太久了，请换一道题重新开始",
      );
    const storage = new TutoringStorage(this.db, id);
    this.active.add(id);
    let released = false;
    return {
      id,
      messages,
      storage,
      complete: (answer) => {
        if (released) throw new Error("Conversation turn has already ended");
        this.db.exec("BEGIN IMMEDIATE");
        try {
          const changed = this.db
            .prepare(
              "UPDATE tutoring_conversations SET revision=revision+1,updated_at=? WHERE id=? AND user_id=? AND revision=?",
            )
            .run(
              Math.max(Date.now(), row.updated_at + 1),
              id,
              userId,
              row.revision,
            );
          if (changed.changes !== 1)
            throw new AppError(
              409,
              "CONVERSATION_CONTEXT_MISMATCH",
              "对话已更新，本轮未保存，请重新加载后重试",
            );
          const insert = this.db.prepare(
            "INSERT INTO tutoring_messages(conversation_id,position,role,content,image) VALUES (?,?,?,?,?)",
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
              message.image ?? null,
            );
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      },
      release: () => {
        released = true;
        this.active.delete(id);
      },
    };
  }
}
