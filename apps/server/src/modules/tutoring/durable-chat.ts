import { turnIdentity } from "./turn-identity";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { TutoringChatRequest } from "@ai-tutor/shared";
import type { LanguageModel, ToolSet } from "ai";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import {
  createRegistry,
  Harness,
  MemoryStorage,
  type Conversation,
  type Storage,
} from "@earendil-works/pi-durable";
import { AppError } from "../../http/errors";
import type { StreamPiece } from "../../infra/llm/ai-sdk";
import { createTutoringModels, MODEL_REF } from "../../infra/llm/pi-model";
import {
  importTranscript,
  sameTranscript,
  toDurableMessage,
  userInput,
} from "./durable-transcript";
import { tutorPrompt } from "./tutor.prompt";
import type { TutorMemory } from "./memory.schema";

/** Observe provider deltas without persisting private reasoning in the transcript. */
function observeModel(
  models: Models,
  signal: AbortSignal,
  continuation: boolean,
  onPiece: (piece: StreamPiece) => void,
  onEnd: (message: AssistantMessage) => void,
) {
  const original = models.streamSimple.bind(models);
  models.streamSimple = (model, context, options) => {
    // Legacy callers can end history with an assistant message. The empty input
    // is a durable continuation command, not a new model-visible user message.
    const transcript = continuation
      ? { ...context, messages: context.messages.slice(0, -1) }
      : context;
    const stream = original(model, transcript, {
      ...options,
      signal: options?.signal
        ? AbortSignal.any([signal, options.signal])
        : signal,
    });
    const iterate = stream[Symbol.asyncIterator].bind(stream);
    stream[Symbol.asyncIterator] = async function* () {
      for await (const event of { [Symbol.asyncIterator]: iterate }) {
        if (event.type === "text_delta")
          onPiece({ type: "text", text: event.delta });
        if (event.type === "thinking_delta")
          onPiece({ type: "reasoning", text: event.delta });
        if (event.type === "error") onEnd(event.error);
        if (event.type === "done") onEnd(event.message);
        yield event;
      }
    };
    return stream;
  };
}

/**
 * One Harness owns a business conversation for this HTTP operation. Every SDK
 * commit is durable; closing a viewer releases all listeners and the scheduler.
 */
export async function durableChat(
  model: LanguageModel,
  request: TutoringChatRequest,
  signal?: AbortSignal,
  saved?: Storage,
  memories: TutorMemory[] = [],
  tools?: ToolSet,
  onRetry?: () => void,
): Promise<AsyncIterableIterator<StreamPiece>> {
  signal?.throwIfAborted();
  const storage = saved ?? new MemoryStorage();
  // Saved conversations keep the administrator's effort. Every stateless turn has a mode.
  const mode = saved ? undefined : (request.answerMode ?? "standard");
  const queue: StreamPiece[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let failure: unknown;
  let failed = false;
  let last: AssistantMessage | undefined;
  let streamed = "";
  const controller = new AbortController();
  const continuation = request.messages.at(-1)!.role === "assistant";
  const history = (
    continuation ? request.messages : request.messages.slice(0, -1)
  ).map(toDurableMessage);
  const models = createTutoringModels(
    model,
    request.model,
    tools,
    onRetry,
    mode,
  );
  const instructions = tutorPrompt(
    request.studentContext,
    memories,
    !!tools,
    request.reviewedAnswer,
  );
  observeModel(
    models,
    controller.signal,
    continuation,
    (piece) => {
      if (signal?.aborted) return;
      if (piece.type === "text") streamed += piece.text;
      if (piece.type === "text" || request.reasoning) {
        queue.push(piece);
        wake?.();
      }
    },
    (message) => {
      last = message;
    },
  );
  let harness: Harness | undefined;
  let root: Conversation | undefined;
  const abort = () => {
    controller.abort(signal?.reason);
    wake?.();
    void root?.abort(BACKGROUND_CONTEXT).catch((error: unknown) => {
      failure = error;
      failed = true;
      wake?.();
    });
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();

  const running = (async () => {
    try {
      signal?.throwIfAborted();
      harness = await Harness.open(
        storage,
        {
          models,
          registry: createRegistry(),
          settings: {
            retry: { enabled: false, maxRetries: 0 },
            // Preserve AI SDK's two pre-output retries, but never retry a whole
            // durable generation and replay text that has already been streamed.
            stream: { maxRetries: 2 },
            compaction: { enabled: false },
          },
        },
        BACKGROUND_CONTEXT,
      );
      root = await harness.root(BACKGROUND_CONTEXT, {
        agent: {
          model: MODEL_REF,
          instructions,
        },
        init: (tx, id) => importTranscript(tx, id, history),
      });
      const conversationId = root.id;
      signal?.throwIfAborted();
      // Completed business turns are the public history. A failed/cancelled turn
      // stays in the journal for diagnosis, but never enters the next prompt.
      const prefix = `${turnIdentity(request)}:`;
      const previous = (
        await storage.scanSubmissions(
          { conversationId: root.id, order: "descending" },
          1,
          undefined,
          BACKGROUND_CONTEXT,
        )
      ).items[0];
      // A crash can land after the SDK commit but before the public-history
      // projection. Reuse that receipt, rather than admitting the input twice.
      const recovering =
        previous?.type === "input" &&
        previous.status !== "unanswered" &&
        previous.requestId?.startsWith(prefix);
      if (!recovering) {
        const view = await root.context(BACKGROUND_CONTEXT);
        if (!sameTranscript(view.messages, history)) {
          await root.abort(BACKGROUND_CONTEXT);
          await root.reset(undefined, BACKGROUND_CONTEXT);
          await root.commit(
            (tx) => importTranscript(tx, conversationId, history),
            BACKGROUND_CONTEXT,
          );
        }
      }
      await root.configure(
        {
          model: MODEL_REF,
          instructions,
        },
        BACKGROUND_CONTEXT,
      );
      signal?.throwIfAborted();
      const submission = recovering
        ? await harness.submission(previous.id, BACKGROUND_CONTEXT)
        : await root.submit(
            {
              type: "input",
              requestId: `${prefix}${previous?.id ?? 0}`,
              content: continuation
                ? []
                : userInput(toDurableMessage(request.messages.at(-1)!)),
              ...(continuation ? { entry: { kind: "tutoring.continue" } } : {}),
              whenBusy: "reject",
            },
            BACKGROUND_CONTEXT,
          );
      if (!submission) throw new Error("Durable tutoring receipt is missing");
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      signal?.throwIfAborted();
      if (settled.status !== "done" || settled.type !== "input") {
        if (
          last &&
          "code" in last &&
          typeof last.code === "string" &&
          "status" in last &&
          typeof last.status === "number" &&
          last.status >= 400 &&
          last.status < 600
        ) {
          throw new AppError(
            last.status as ContentfulStatusCode,
            last.code,
            last.errorMessage || "AI 服务暂时不可用，请稍后再试",
          );
        }
        throw new Error(
          last?.errorMessage || "Durable tutoring submission did not complete",
        );
      }
      const stored = await storage.entry(settled.answer, BACKGROUND_CONTEXT);
      const answer = stored?.entry.model?.find(
        (message) => message.role === "assistant",
      );
      const text =
        answer?.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("") ?? "";
      if (!text.trim() || answer?.stopReason !== "stop")
        throw new Error("Model completed without an answer");
      if (!text.startsWith(streamed))
        throw new Error(
          "Durable tutoring stream differs from committed answer",
        );
      if (text.length > streamed.length)
        queue.push({ type: "text", text: text.slice(streamed.length) });
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      signal?.removeEventListener("abort", abort);
      try {
        await harness?.close(BACKGROUND_CONTEXT);
      } catch (error) {
        failed = true;
        failure = error;
      }
      ended = true;
      wake?.();
    }
  })();

  const iterator: AsyncIterableIterator<StreamPiece> = {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      while (!queue.length && !ended && !signal?.aborted)
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      wake = undefined;
      if (signal?.aborted) {
        abort();
        await running;
        throw new AppError(400, "REQUEST_CANCELLED", "已取消");
      }
      if (queue.length) return { done: false, value: queue.shift()! };
      if (failed) throw failure;
      return { done: true, value: undefined };
    },
    async return() {
      abort();
      await running;
      return { done: true, value: undefined };
    },
  };
  try {
    const first = await iterator.next();
    let pending = !first.done;
    return {
      ...iterator,
      async next() {
        if (pending) {
          pending = false;
          return first;
        }
        return iterator.next();
      },
    };
  } catch (error) {
    await iterator.return?.();
    throw error;
  }
}
