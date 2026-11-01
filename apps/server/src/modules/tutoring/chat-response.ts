import type { TutoringChatRequest } from "@ai-tutor/shared";
import type { Context } from "hono";
import { stream } from "hono/streaming";
import { AppError } from "../../http/errors";
import {
  coalescePieces,
  DEFAULT_NDJSON_FLUSH_MS,
  type StreamPiece,
} from "../../infra/llm/ai-sdk";
import type { TutoringService } from "./tutoring.service";

const PLAIN = {
  contentType: "text/plain; charset=utf-8",
  piece: (piece: StreamPiece) => piece.text,
  interrupted: "\n\n（连接中断了，请再发一次）",
};
const NDJSON = {
  contentType: "application/x-ndjson; charset=utf-8",
  piece: (piece: StreamPiece) => `${JSON.stringify(piece)}\n`,
  interrupted: `${JSON.stringify({ type: "error", code: "STREAM_INTERRUPTED", message: "连接中断了，请再发一次" })}\n`,
};

// Every request owns its stream and cancellation lifecycle.
export async function streamTutoringResponse(
  c: Context,
  tutoring: TutoringService,
  request: TutoringChatRequest,
  options: {
    ndjsonFlushMs?: number;
  } = {},
): Promise<Response> {
  const operation = new AbortController();
  const requestSignal = c.req.raw.signal;
  const abortRequest = () => operation.abort(requestSignal.reason);
  requestSignal.addEventListener("abort", abortRequest, { once: true });
  if (requestSignal.aborted) abortRequest();

  const format = request.reasoning ? NDJSON : PLAIN;
  let chunks: AsyncIterable<StreamPiece> | undefined;
  try {
    // Wait for first output so upstream failures can still return a JSON error.
    chunks = await tutoring.chat(request, operation.signal);
    if (operation.signal.aborted)
      throw new AppError(400, "REQUEST_CANCELLED", "已取消");
    if (format === NDJSON)
      chunks = coalescePieces(chunks, {
        flushMs: options.ndjsonFlushMs ?? DEFAULT_NDJSON_FLUSH_MS,
      });
  } catch (err) {
    try {
      await chunks?.[Symbol.asyncIterator]().return?.();
    } finally {
      requestSignal.removeEventListener("abort", abortRequest);
    }
    throw err;
  }

  c.header("Content-Type", format.contentType);
  c.header("Cache-Control", "no-store, no-transform");
  return stream(c, async (out) => {
    out.onAbort(() => operation.abort());
    // Finish Harness cleanup before ending a cancelled response.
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
    try {
      for await (const piece of chunks) {
        if (operation.signal.aborted) break;
        if (piece.type === "text") answer += piece.text;
        await write(format.piece(piece));
      }
      if (operation.signal.aborted) return;
      if (!answer.trim()) throw new Error("Model completed without an answer");
    } catch (err) {
      if (!operation.signal.aborted) {
        console.error("tutoring chat: stream failed", err);
        await write(format.interrupted);
      }
    } finally {
      requestSignal.removeEventListener("abort", abortRequest);
      if (operation.signal.aborted) out.abort();
    }
  });
}
