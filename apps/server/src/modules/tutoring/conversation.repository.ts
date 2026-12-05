import { provisionalTitle } from "./conversation-title";
import { randomUUID } from "node:crypto";
import type { Database, Queryable } from "../../infra/db/database";
import {
  CHAT_HISTORY_IMAGE_CHARS,
  type ChatMessage,
  type ConversationDetail,
  type ConversationSummary,
  type TutoringChatRequest,
  type StoredChatMessage,
} from "@ai-tutor/shared";
import {
  isCanonicalImage,
  tutoringChatRequestSchema,
} from "@ai-tutor/shared/schemas";
import type { Storage } from "@earendil-works/pi-durable";
import type { ObjectStore } from "../../infra/storage/object-store";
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
  needs_attention: boolean;
}

export interface ConversationTurn {
  id: string;
  revision: number;
  messages: StoredChatMessage[];
  storage: Storage;
  /**
   * Commit the answer in one transaction. `receipt` runs inside it with the
   * transaction session, so execution completion commits with the history.
   */
  complete(
    answer: string,
    receipt?: (tx: Queryable) => Promise<void>,
    questions?: { meta: QuestionMeta; assets: QuestionAsset[] },
  ): Promise<void>;
  release(): void;
}

function summary(row: ConversationRow): ConversationSummary {
  return {
    id: row.id,
    title: row.title,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    needsAttention: row.needs_attention,
    revision: row.revision,
  };
}

// Owners come from trusted backends; this store has no account-system dependency.
export class ConversationRepository {
  /** conversation id → owner of the turn holding it */
  private readonly active = new Map<string, string>();
  /** owners whose conversations are being cleared */
  private readonly clearing = new Set<string>();
  readonly executions: ExecutionRepository;
  readonly memories: MemoryRepository;
  readonly questions: QuestionRepository;

  /**
   * `images` holds image bytes AI Tutor stores itself; without it (tests, tools) images
   * stay inline in the database as before.
   */
  constructor(
    private readonly db: Database,
    readonly images?: ObjectStore,
  ) {
    this.executions = new ExecutionRepository(db);
    this.memories = new MemoryRepository(db);
    this.questions = new QuestionRepository(db);
  }

  /** Mark the previous process's running executions interrupted; call once at startup. */
  async init(): Promise<this> {
    await this.executions.init();
    return this;
  }

  private async row(
    owner: string,
    id: string,
    q: Queryable = this.db,
  ): Promise<ConversationRow> {
    const row = await q.one<ConversationRow>(
      "SELECT * FROM agent_conversations WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL",
      [id, owner],
    );
    if (!row) throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在");
    return row;
  }

  async list(
    owner: string,
    includeIncomplete = false,
    needsAttention?: boolean,
  ): Promise<ConversationSummary[]> {
    const rows = await this.db.query<ConversationRow>(
      `SELECT * FROM agent_conversations WHERE owner_id=$1 AND deleted_at IS NULL
       AND ($3::boolean IS NULL OR needs_attention=$3)
       AND ($3 IS TRUE OR revision>0 OR ($2::boolean AND EXISTS(SELECT 1 FROM agent_executions e WHERE e.conversation_id=agent_conversations.id)))
       ORDER BY updated_at DESC,id DESC`,
      [owner, includeIncomplete, needsAttention ?? null],
    );
    return rows.map(summary);
  }

  async saveFirstTurnTitle(
    owner: string,
    id: string,
    title: string,
  ): Promise<void> {
    await this.db.run(
      "UPDATE agent_conversations SET title=$1 WHERE id=$2 AND owner_id=$3 AND deleted_at IS NULL AND revision>0",
      [title, id, owner],
    );
  }

  async remove(owner: string, id: string): Promise<void> {
    await this.row(owner, id);
    const busy = () =>
      new AppError(
        409,
        "CONVERSATION_BUSY",
        "该对话正在生成回答，请先停止再删除",
      );
    if (this.active.has(id)) throw busy();
    this.active.set(id, owner);
    try {
      await this.db.transaction(async (tx) => {
        if (
          await tx.one(
            "SELECT 1 FROM agent_executions WHERE conversation_id=$1 AND owner_id=$2 AND status='running' LIMIT 1",
            [id, owner],
          )
        )
          throw busy();
        const changed = await tx.run(
          "UPDATE agent_conversations SET deleted_at=$1 WHERE id=$2 AND owner_id=$3 AND deleted_at IS NULL",
          [Date.now(), id, owner],
        );
        if (!changed)
          throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在");
        await this.memories.invalidateDetached(owner, tx);
      });
    } finally {
      this.active.delete(id);
    }
  }

  async clear(owner: string): Promise<number> {
    // Refused while any of the owner's turns holds a lock, including a first turn
    // whose conversation row is still being inserted; new turns wait for the clear.
    if (this.clearing.has(owner) || [...this.active.values()].includes(owner))
      throw new AppError(
        409,
        "CONVERSATION_BUSY",
        "仍有回答正在生成，请先停止再清除",
      );
    this.clearing.add(owner);
    try {
      return await this.db.transaction(async (tx) => {
        if (
          await tx.one(
            "SELECT 1 FROM agent_executions e JOIN agent_conversations c ON c.id=e.conversation_id WHERE c.owner_id=$1 AND c.deleted_at IS NULL AND e.status='running' LIMIT 1",
            [owner],
          )
        )
          throw new AppError(
            409,
            "CONVERSATION_BUSY",
            "仍有回答正在生成，请先停止再清除",
          );
        const changed = await tx.run(
          "UPDATE agent_conversations SET deleted_at=$1 WHERE owner_id=$2 AND deleted_at IS NULL",
          [Date.now(), owner],
        );
        await this.memories.invalidateDetached(owner, tx);
        return changed;
      });
    } finally {
      this.clearing.delete(owner);
    }
  }

  async detail(owner: string, id: string): Promise<ConversationDetail> {
    // Read revision and messages in one snapshot, including an empty first-turn shell.
    const rows = await this.db.query<
      ConversationRow & {
        role: ChatMessage["role"] | null;
        content: string;
        image: string | null;
        position: number;
        meta: string | null;
      }
    >(
      `SELECT c.*,m.role,m.content,m.image,m.position,m.meta
       FROM agent_conversations c LEFT JOIN agent_messages m ON m.conversation_id=c.id
       WHERE c.id=$1 AND c.owner_id=$2 AND c.deleted_at IS NULL ORDER BY m.position`,
      [id, owner],
    );
    const row = rows[0];
    if (!row) throw new AppError(404, "CONVERSATION_NOT_FOUND", "对话不存在");
    const messages: StoredChatMessage[] = [];
    for (const message of rows) {
      if (message.role === null) continue;
      messages.push({
        role: message.role,
        content: message.content,
        ...(message.image === null ? {} : { image: message.image }),
        ...(message.meta === null
          ? {}
          : {
              position: message.position,
              meta: questionMetaSchema.parse(JSON.parse(message.meta)),
            }),
      });
    }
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
        (await this.detail(owner, request.conversationId)).messages,
        originals,
      );
      await TutoringStorage.prepareReplay(
        this.db,
        request.conversationId,
        originals,
      );
    }
    const turn = await this.begin(owner, request, originals);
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

  async begin(
    owner: string,
    request: TutoringChatRequest,
    originals?: SharedOriginals,
  ): Promise<ConversationTurn> {
    const id =
      request.conversationId ?? originals?.conversationId ?? randomUUID();
    // Take the lock before any await, so neither a second turn nor a concurrent clear
    // can pass its check while this one is still reading the conversation.
    if (this.active.has(id) || this.clearing.has(owner))
      throw new AppError(
        409,
        "CONVERSATION_BUSY",
        "这段对话正在回答中，请稍后重试",
      );
    this.active.set(id, owner);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.active.delete(id);
    };
    try {
      if (request.conversationId) await this.row(owner, id);
      return await this.prepare(
        owner,
        id,
        request,
        originals,
        release,
        () => released,
      );
    } catch (error) {
      release();
      throw error;
    }
  }

  private async prepare(
    owner: string,
    id: string,
    request: TutoringChatRequest,
    originals: SharedOriginals | undefined,
    release: () => void,
    isReleased: () => boolean,
  ): Promise<ConversationTurn> {
    if (!request.conversationId) {
      const title = provisionalTitle(request.messages);
      const now = Date.now();
      // Empty first-turn shells remain retryable but never appear in history lists.
      await this.db.run(
        "INSERT INTO agent_conversations(id,owner_id,title,created_at,updated_at) VALUES($1,$2,$3,$4,$5)",
        [id, owner, title, now, now],
      );
    }
    const row = await this.row(owner, id);
    const persisted = (await this.detail(owner, id)).messages.map((message) =>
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
    // New uploads stored as bytes must be canonical base64, to come back as the same
    // text. Earlier history is not re-checked; BFF-held originals keep their text.
    if (
      originals?.storesBytes() &&
      incoming.some(
        (message) =>
          message.image?.startsWith("data:") &&
          !isCanonicalImage(message.image),
      )
    )
      throw new AppError(400, "INVALID_IMAGE", "图片编码无效");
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
    const storage = await TutoringStorage.open(this.db, id, originals);
    return {
      id,
      revision: row.revision,
      messages,
      storage,
      complete: (answer, receipt, questions) => {
        if (isReleased())
          return Promise.reject(
            new Error("Conversation turn has already ended"),
          );
        assertAnswerSize(answer);
        return (async () => {
          // Question crops go to the object store before the rows that reference them.
          if (questions && originals)
            for (const asset of questions.assets)
              await originals.keep(asset.image);
          // The writes above may outlast a stop or deadline that released the turn.
          if (isReleased())
            throw new Error("Conversation turn has already ended");
          await this.db.transaction(async (tx) => {
            const changed = await tx.run(
              "UPDATE agent_conversations SET revision=revision+1,updated_at=$1 WHERE id=$2 AND owner_id=$3 AND revision=$4 AND deleted_at IS NULL",
              [
                Math.max(Date.now(), row.updated_at + 1),
                id,
                owner,
                row.revision,
              ],
            );
            if (changed !== 1)
              throw new AppError(
                409,
                "CONVERSATION_CONTEXT_MISMATCH",
                "对话已更新，本轮未保存，请重新加载后重试",
              );
            const appended: ChatMessage[] = [
              ...incoming,
              { role: "assistant", content: answer },
            ];
            for (const [index, message] of appended.entries())
              await tx.run(
                "INSERT INTO agent_messages(conversation_id,position,role,content,image) VALUES($1,$2,$3,$4,$5)",
                [
                  id,
                  persisted.length + index,
                  message.role,
                  message.content,
                  message.image
                    ? (originals?.stored(message.image) ?? message.image)
                    : null,
                ],
              );
            if (questions)
              await this.questions.commit(
                tx,
                owner,
                id,
                messages.map((message) => message.role).lastIndexOf("user"),
                questions.meta,
                questions.assets,
                originals,
              );
            await receipt?.(tx);
          });
        })();
      },
      // Idempotent: a committed turn unlocks early, and its final cleanup must not
      // remove the lock of a follow-up turn that has since started.
      release,
    };
  }
}
