import { tutoringChatRequestSchema } from "@ai-tutor/shared/schemas";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import { AppError, parseJsonBody } from "../../http/errors";
import {
  coalescePieces,
  DEFAULT_NDJSON_FLUSH_MS,
  type StreamPiece,
} from "../../infra/llm/ai-sdk";
import type { TutoringService } from "./tutoring.service";

const INTERRUPTED_NOTICE = "\n\n（连接中断了，请再发一次）";

// 默认输出纯文本；reasoning 模式每行一个 JSON 事件，思考和正文分开，中断用 error 事件表示
const PLAIN = {
  contentType: "text/plain; charset=utf-8",
  piece: (piece: StreamPiece) => piece.text,
  interrupted: INTERRUPTED_NOTICE,
};
const NDJSON = {
  contentType: "application/x-ndjson; charset=utf-8",
  piece: (piece: StreamPiece) => `${JSON.stringify(piece)}\n`,
  interrupted: `${JSON.stringify({
    type: "error",
    code: "STREAM_INTERRUPTED",
    message: "连接中断了，请再发一次",
  })}\n`,
};

export interface TutoringRouteOptions {
  // NDJSON 合并窗口（毫秒），0 表示每个上游片段单独一行
  ndjsonFlushMs?: number;
}

export function tutoringRoutes(
  tutoring: TutoringService,
  { ndjsonFlushMs = DEFAULT_NDJSON_FLUSH_MS }: TutoringRouteOptions = {},
): Hono {
  return new Hono().post("/chat", async (c) => {
    const request = await parseJsonBody(c, tutoringChatRequestSchema);
    const operation = new AbortController();
    const requestSignal = c.req.raw.signal;
    const abortRequest = () => operation.abort(requestSignal.reason);
    requestSignal.addEventListener("abort", abortRequest, { once: true });
    if (requestSignal.aborted) abortRequest();

    const format = request.reasoning ? NDJSON : PLAIN;
    let chunks: AsyncIterable<StreamPiece>;
    try {
      // Wait for first output so upstream failures can still return a JSON error.
      chunks = await tutoring.chat(request, operation.signal);
      if (operation.signal.aborted)
        throw new AppError(400, "REQUEST_CANCELLED", "已取消");
      // Each NDJSON event carries a JSON wrapper, so merge tiny deltas before writing.
      if (format === NDJSON)
        chunks = coalescePieces(chunks, { flushMs: ndjsonFlushMs });
    } catch (err) {
      requestSignal.removeEventListener("abort", abortRequest);
      throw err;
    }

    c.header("Content-Type", format.contentType);
    // Prevent proxy compression from buffering small incremental text writes.
    c.header("Cache-Control", "no-store, no-transform");
    return stream(c, async (out) => {
      // Body cancellation and socket/request cancellation stop the same model call.
      out.onAbort(() => operation.abort());
      const abortResponse = () => out.abort();
      operation.signal.addEventListener("abort", abortResponse, { once: true });
      try {
        if (operation.signal.aborted) {
          out.abort();
          return;
        }
        for await (const piece of chunks) {
          if (operation.signal.aborted) break;
          await out.write(format.piece(piece));
        }
      } catch (err) {
        if (!operation.signal.aborted) {
          console.error("tutoring chat: stream broken", err);
          await out.write(format.interrupted);
        }
      } finally {
        operation.signal.removeEventListener("abort", abortResponse);
        requestSignal.removeEventListener("abort", abortRequest);
      }
    });
  });
}
