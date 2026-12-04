import type {
  TutoringChatRequest,
  TutoringStreamEvent,
} from "@ai-tutor/shared";
import type { ToolSet } from "ai";
import type { Storage } from "@earendil-works/pi-durable";
import type { Context } from "hono";
import { stream } from "hono/streaming";
import { AppError } from "../../http/errors";
import {
  coalescePieces,
  DEFAULT_STREAM_EVENT_FLUSH_MS,
  type StreamPiece,
} from "../../infra/llm/ai-sdk";
import type { TutoringService } from "./tutoring.service";
import type { TutorMemory } from "./memory.schema";
import type { MemoryStatus } from "./memory.service";

const PLAIN = {
  contentType: "text/plain; charset=utf-8",
  piece: (piece: StreamPiece) => piece.text,
  interrupted: "\n\n（连接中断了，请再发一次）",
  error: (_code: string, message: string) => `\n\n（${message}）`,
};
const ndjson = (event: TutoringStreamEvent) => `${JSON.stringify(event)}\n`;
const NDJSON = {
  contentType: "application/x-ndjson; charset=utf-8",
  piece: (piece: StreamPiece) => ndjson(piece),
  interrupted: ndjson({
    type: "error",
    code: "STREAM_INTERRUPTED",
    message: "连接中断了，请再发一次",
  }),
  error: (code: string, message: string) =>
    ndjson({ type: "error", code, message }),
};
const sse = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const SSE = {
  contentType: "text/event-stream; charset=utf-8",
  piece: (piece: StreamPiece) => sse(piece.type, { text: piece.text }),
  interrupted: sse("error", {
    code: "STREAM_INTERRUPTED",
    message: "连接中断了，请明确恢复或重试",
  }),
  error: (code: string, message: string) => sse("error", { code, message }),
};

// One negotiation for the SSE format decides both the output format and whether memory runs,
// so `memoryStatus` and the stream can never disagree about the client's choice.
export function acceptsEventStream(c: Context): boolean {
  return (
    c.req
      .header("Accept")
      ?.split(",")
      .some((value) => value.trim().split(";")[0] === "text/event-stream") ??
    false
  );
}

// Stateless generation follows its viewer. An admitted execution only loses its output sink.
export async function streamTutoringResponse(
  c: Context,
  tutoring: TutoringService,
  request: TutoringChatRequest,
  options: {
    storage?: Storage;
    tools?: ToolSet;
    /** Commits history and completion together; rejects if the turn was stopped. */
    complete?: (answer: string) => Promise<void> | void;
    release?: () => void;
    executionId?: string;
    conversationId?: string;
    progress?: (text: string) => void;
    onReasoning?: (delta: string) => void;
    onRetry?: () => void;
    failed?: (code: string) => Promise<void> | void;
    execution?: AbortController;
    /** Bound a stateless turn that has no execution deadline of its own. */
    deadlineMs?: number;
    streamEventFlushMs?: number;
    selectMemories?: (signal: AbortSignal) => Promise<TutorMemory[]>;
    learnMemories?: (signal: AbortSignal) => Promise<MemoryStatus>;
  } = {},
): Promise<Response> {
  const operation = options.execution ?? new AbortController();
  const deadline =
    options.deadlineMs === undefined
      ? undefined
      : setTimeout(
          () =>
            operation.abort(
              new AppError(504, "EXECUTION_TIMEOUT", "回答生成超时"),
            ),
          options.deadlineMs,
        );
  deadline?.unref();
  const release = () => {
    clearTimeout(deadline);
    options.release?.();
  };
  // Recording the failure must not hide the original error or skip cleanup. Call it
  // only when a callback exists, so stateless cleanup stays synchronous.
  const markFailed = async (code: string) => {
    try {
      await options.failed?.(code);
    } catch (error) {
      console.error("tutoring chat: failed to record the execution end", error);
    }
  };
  const interruption = () =>
    operation.signal.reason instanceof AppError
      ? operation.signal.reason.code
      : "EXECUTION_INTERRUPTED";
  const requestSignal = c.req.raw.signal;
  let detach: (() => void) | undefined;
  const abortRequest = () => {
    if (options.execution) detach?.();
    else operation.abort(requestSignal.reason);
  };
  requestSignal.addEventListener("abort", abortRequest, { once: true });
  if (requestSignal.aborted) abortRequest();

  const acceptsSse = acceptsEventStream(c);
  const format = acceptsSse ? SSE : request.reasoning ? NDJSON : PLAIN;
  let chunks: AsyncIterable<StreamPiece> | undefined;
  let memoryStatus: MemoryStatus | undefined;
  try {
    let memories: TutorMemory[] = [];
    try {
      memories = (await options.selectMemories?.(operation.signal)) ?? [];
    } catch {
      memoryStatus = "unavailable";
    }
    if (operation.signal.aborted)
      throw new AppError(400, "REQUEST_CANCELLED", "已取消");
    // Wait for first output so upstream failures can still return a JSON error.
    chunks = await tutoring.chat(
      request,
      operation.signal,
      options.storage,
      memories,
      options.tools,
      options.onRetry,
    );
    if (operation.signal.aborted)
      throw new AppError(400, "REQUEST_CANCELLED", "已取消");
    if (format !== PLAIN)
      chunks = coalescePieces(chunks, {
        flushMs: options.streamEventFlushMs ?? DEFAULT_STREAM_EVENT_FLUSH_MS,
      });
  } catch (err) {
    if (options.failed)
      await markFailed(
        operation.signal.aborted
          ? interruption()
          : err instanceof AppError && err.code === "UPSTREAM_BUSY"
            ? err.code
            : "GENERATION_FAILED",
      );
    try {
      await chunks?.[Symbol.asyncIterator]().return?.();
    } finally {
      release();
      requestSignal.removeEventListener("abort", abortRequest);
    }
    throw operation.signal.reason instanceof AppError
      ? operation.signal.reason
      : err;
  }

  c.header("Content-Type", format.contentType);
  c.header("Cache-Control", "no-store, no-transform");
  return stream(c, async (out) => {
    if (options.execution) {
      detach = () => out.abort();
      if (requestSignal.aborted) detach();
    } else out.onAbort(() => operation.abort());
    // Finish Harness cleanup before ending a cancelled response.
    const write = async (text: string) => {
      if (out.aborted) return;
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
    // A final event after the operation was aborted, bounded against backpressure.
    const bounded = async (text: string) => {
      if (out.aborted) return;
      await Promise.race([
        out.write(text).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1000).unref()),
      ]);
    };
    let answer = "";
    let saving = false;
    let committed = false;
    // A stop committed while the answer was being saved: the save rolled back, and the
    // stream ends as a cancellation even if the stop's abort has not reached us yet.
    let stopped = false;
    try {
      for await (const piece of chunks) {
        if (operation.signal.aborted) break;
        if (piece.type === "text") {
          answer += piece.text;
          options.progress?.(answer);
        } else options.onReasoning?.(piece.text);
        await write(format.piece(piece));
      }
      if (operation.signal.aborted) return;
      if (!answer.trim()) throw new Error("Model completed without an answer");
      saving = true;
      // A stop that lands during the history transaction makes it roll back: the
      // execution's completion is guarded on its running status in the same transaction.
      await options.complete?.(answer);
      committed = true;
      if (options.learnMemories) {
        try {
          const status = await options.learnMemories(operation.signal);
          if (memoryStatus !== "unavailable") memoryStatus = status;
        } catch {
          memoryStatus = "unavailable";
        }
      }
      if (format === SSE) {
        const done = sse("done", {
          conversationId: options.conversationId,
          executionId: options.executionId,
          memoryStatus,
        });
        // The answer is saved: a later abort (deadline, shutdown) during memory learning
        // must still end the stream with done, or the caller takes it as interrupted.
        if (operation.signal.aborted) await bounded(done);
        else await write(done);
      }
    } catch (err) {
      stopped =
        saving &&
        err instanceof AppError &&
        err.code === "EXECUTION_STATE_CHANGED";
      if (stopped) return;
      if (options.failed)
        await markFailed(
          operation.signal.aborted
            ? interruption()
            : saving
              ? "CONVERSATION_SAVE_FAILED"
              : "GENERATION_FAILED",
        );
      if (!operation.signal.aborted) {
        console.error("tutoring chat: stream or persistence failed", err);
        if (saving) {
          const code =
            err instanceof AppError ? err.code : "CONVERSATION_SAVE_FAILED";
          const message =
            err instanceof AppError
              ? err.message
              : "会话保存失败，本轮未保存，请重试";
          await write(format.error(code, message));
        } else await write(format.interrupted);
      }
    } finally {
      // After the answer is saved, a late abort (e.g. during memory learning) is not
      // a failure: the execution is completed and the history holds the answer.
      if (operation.signal.aborted && !committed && options.failed)
        await markFailed(interruption());
      // A deadline is not a viewer's choice: say so, or the caller sees a clean end
      // of stream and takes a truncated answer as complete. Bounded against backpressure.
      if (
        !committed &&
        interruption() === "EXECUTION_TIMEOUT" &&
        operation.signal.aborted &&
        !out.aborted
      )
        await bounded(format.error("EXECUTION_TIMEOUT", "回答生成超时"));
      release();
      requestSignal.removeEventListener("abort", abortRequest);
      if ((operation.signal.aborted || stopped) && !committed) out.abort();
    }
  });
}
