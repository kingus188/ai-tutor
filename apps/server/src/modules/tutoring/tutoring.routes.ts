import { tutoringChatRequestSchema } from "@ai-tutor/shared/schemas";
import type { Hono } from "hono";
import { stream } from "hono/streaming";
import { AppError, parseJsonBody } from "../../http/errors";
import {
  coalescePieces,
  DEFAULT_NDJSON_FLUSH_MS,
  type StreamPiece,
} from "../../infra/llm/ai-sdk";
import { authenticatedRouter, sessionUser } from "../auth/auth.routes";
import type { AuthService } from "../auth/auth.service";
import type {
  ConversationRepository,
  ConversationTurn,
} from "./conversation.repository";
import type { TutoringService } from "./tutoring.service";

const INTERRUPTED_NOTICE = "\n\n（连接中断了，请再发一次）";
const PLAIN = {
  contentType: "text/plain; charset=utf-8",
  piece: (piece: StreamPiece) => piece.text,
  interrupted: INTERRUPTED_NOTICE,
  error: (_code: string, message: string) => `\n\n（${message}）`,
};
const NDJSON = {
  contentType: "application/x-ndjson; charset=utf-8",
  piece: (piece: StreamPiece) => `${JSON.stringify(piece)}\n`,
  interrupted: `${JSON.stringify({ type: "error", code: "STREAM_INTERRUPTED", message: "连接中断了，请再发一次" })}\n`,
  error: (code: string, message: string) =>
    `${JSON.stringify({ type: "error", code, message })}\n`,
};

export interface TutoringRouteOptions {
  auth?: AuthService;
  conversations?: ConversationRepository;
  // NDJSON 合并窗口（毫秒），0 表示每个上游片段单独一行
  ndjsonFlushMs?: number;
}

export function tutoringRoutes(
  tutoring: TutoringService,
  {
    auth,
    conversations,
    ndjsonFlushMs = DEFAULT_NDJSON_FLUSH_MS,
  }: TutoringRouteOptions = {},
): Hono {
  const router = authenticatedRouter(auth);
  const repository = () => {
    if (!conversations)
      throw new AppError(
        503,
        "CONVERSATIONS_UNAVAILABLE",
        "对话存储暂时不可用，请稍后再试",
      );
    return conversations;
  };
  router.get("/conversations", (c) =>
    c.json(repository().list(sessionUser(auth, c).id)),
  );
  router.get("/conversations/:id", (c) =>
    c.json(repository().detail(sessionUser(auth, c).id, c.req.param("id"))),
  );
  return router.post("/chat", async (c) => {
    const request = await parseJsonBody(c, tutoringChatRequestSchema);
    let turn: ConversationTurn;
    try {
      turn = repository().begin(sessionUser(auth, c).id, request);
    } catch (err) {
      if (err instanceof AppError) throw err;
      console.error("tutoring chat: storage unavailable", err);
      throw new AppError(
        500,
        "CONVERSATION_SAVE_FAILED",
        "对话保存失败，请稍后重试",
      );
    }
    c.header("X-Conversation-Id", turn.id);
    const operation = new AbortController();
    const requestSignal = c.req.raw.signal;
    const abortRequest = () => operation.abort(requestSignal.reason);
    requestSignal.addEventListener("abort", abortRequest, { once: true });
    if (requestSignal.aborted) abortRequest();

    const format = request.reasoning ? NDJSON : PLAIN;
    let chunks: AsyncIterable<StreamPiece> | undefined;
    try {
      // Wait for first output so upstream failures can still return a JSON error.
      chunks = await tutoring.chat(
        { ...request, messages: turn.messages },
        operation.signal,
        turn.storage,
      );
      if (operation.signal.aborted)
        throw new AppError(400, "REQUEST_CANCELLED", "已取消");
      if (format === NDJSON)
        chunks = coalescePieces(chunks, { flushMs: ndjsonFlushMs });
    } catch (err) {
      try {
        await chunks?.[Symbol.asyncIterator]().return?.();
      } finally {
        turn.release();
        requestSignal.removeEventListener("abort", abortRequest);
      }
      throw err;
    }

    c.header("Content-Type", format.contentType);
    c.header("Cache-Control", "no-store, no-transform");
    return stream(c, async (out) => {
      out.onAbort(() => operation.abort());
      // Stop waiting on response backpressure, but finish Harness cleanup before
      // ending the response so a consumed cancellation can be retried immediately.
      const write = async (text: string) => {
        let cancelWrite!: () => void;
        const cancelled = new Promise<void>((resolve) => {
          cancelWrite = resolve;
        });
        operation.signal.addEventListener("abort", cancelWrite, { once: true });
        try {
          if (!operation.signal.aborted)
            await Promise.race([out.write(text), cancelled]);
        } finally {
          operation.signal.removeEventListener("abort", cancelWrite);
        }
      };
      let answer = "";
      let saving = false;
      try {
        for await (const piece of chunks) {
          if (operation.signal.aborted) break;
          if (piece.type === "text") answer += piece.text;
          await write(format.piece(piece));
        }
        if (operation.signal.aborted) return;
        if (!answer.trim())
          throw new Error("Model completed without an answer");
        saving = true;
        // No awaits between the final cancellation check and the atomic commit.
        sessionUser(auth, c);
        turn.complete(answer);
      } catch (err) {
        if (!operation.signal.aborted) {
          console.error("tutoring chat: stream or persistence failed", err);
          if (saving) {
            const code =
              err instanceof AppError ? err.code : "CONVERSATION_SAVE_FAILED";
            const message =
              err instanceof AppError
                ? err.message
                : "对话保存失败，本轮未保存，请重试";
            await write(format.error(code, message));
          } else await write(format.interrupted);
        }
      } finally {
        turn.release();
        requestSignal.removeEventListener("abort", abortRequest);
        if (operation.signal.aborted) out.abort();
      }
    });
  });
}
