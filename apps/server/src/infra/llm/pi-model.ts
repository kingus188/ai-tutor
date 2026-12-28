import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  getSystemMessageText,
  renderSystemMessageUpdate,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
  type Models,
  type ProviderStreams,
  type StreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  APICallError,
  wrapLanguageModel,
  streamText,
  stepCountIs,
  type ToolSet,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
} from "ai";
import { setTimeout as delay } from "node:timers/promises";
import { AppError } from "../../http/errors";
import { attachPhotoDetails, prepareChatImages } from "./chat-images";
import { callLabel } from "./call-log";
import type { RequestedEffort } from "@ai-tutor/shared";

export const MODEL_REF = { provider: "ai-tutor", modelId: "tutor" } as const;

const UPSTREAM_BUSY_STATUS = 503;
const MILLISECONDS_PER_SECOND = 1000;
// Busy retries jitter by up to one second and wait for Retry-After in slices.
const BUSY_RETRY_JITTER_MAX_MS = 1000;
const MAX_BUSY_WAIT_SLICE_MS = 60_000;

/** Serializable fields let the HTTP boundary recover the original AppError mapping. */
export type TutoringAssistantMessage = AssistantMessage & {
  code?: string;
  status?: number;
};

const TUTOR_MODEL: Model<Api> = {
  id: MODEL_REF.modelId,
  name: "Tutor",
  api: MODEL_REF.provider,
  provider: MODEL_REF.provider,
  baseUrl: "",
  input: ["text", "image"],
  reasoning: true,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  // The existing AI SDK model/router owns the effective context and output limits.
  contextWindow: Number.MAX_SAFE_INTEGER,
  maxTokens: Number.MAX_SAFE_INTEGER,
};

function initialMessage(model: Model<Api>): TutoringAssistantMessage {
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [],
    timestamp: Date.now(),
    stopReason: "pending",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

/** A caller's history can hold consecutive answers. Some providers require alternating roles. */
function mergeAnswers(messages: ModelMessage[]): ModelMessage[] {
  const merged: ModelMessage[] = [];
  for (const message of messages) {
    const previous = merged.at(-1);
    if (
      previous?.role === "assistant" &&
      message.role === "assistant" &&
      typeof previous.content === "string" &&
      typeof message.content === "string"
    )
      merged[merged.length - 1] = {
        ...previous,
        content: `${previous.content}\n\n${message.content}`,
      };
    else merged.push(message);
  }
  return merged;
}

function toMessages(context: TranscriptContext): ModelMessage[] {
  return context.messages.flatMap((message, index): ModelMessage[] => {
    switch (message.role) {
      case "system":
        if (message.toolsAdded?.length || message.toolsRemoved?.length)
          throw new Error("Tutoring tools are not supported");
        return [
          {
            role: "system",
            content:
              index === 0
                ? getSystemMessageText(message)
                : renderSystemMessageUpdate(message),
          },
        ];
      case "user":
        return [
          {
            role: "user",
            content:
              typeof message.content === "string"
                ? message.content
                : message.content.map((part) =>
                    part.type === "text"
                      ? { type: "text", text: part.text }
                      : {
                          type: "file",
                          data: part.data,
                          mediaType: part.mimeType,
                        },
                  ),
          },
        ];
      case "assistant": {
        if (message.content.some((part) => part.type === "toolCall"))
          throw new Error("Tutoring tool calls are not supported");
        const content = message.content.flatMap((part) =>
          part.type === "text"
            ? [{ type: "text" as const, text: part.text }]
            : [],
        );
        return content.length
          ? [
              {
                role: "assistant",
                content: content.map((part) => part.text).join(""),
              },
            ]
          : [];
      }
      case "toolResult":
        throw new Error("Tutoring tool results are not supported");
    }
  });
}

function toUsage(usage: LanguageModelUsage): AssistantMessage["usage"] {
  const cacheRead = usage.inputTokenDetails.cacheReadTokens ?? 0;
  const cacheWrite = usage.inputTokenDetails.cacheWriteTokens ?? 0;
  return {
    input:
      usage.inputTokenDetails.noCacheTokens ??
      Math.max(0, (usage.inputTokens ?? 0) - cacheRead - cacheWrite),
    output: usage.outputTokens ?? 0,
    cacheRead,
    cacheWrite,
    ...(usage.outputTokenDetails.reasoningTokens === undefined
      ? {}
      : { reasoning: usage.outputTokenDetails.reasoningTokens }),
    totalTokens:
      usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function appError(error: unknown): AppError | undefined {
  const visited = new Set<unknown>();
  while (error && typeof error === "object" && !visited.has(error)) {
    if (error instanceof AppError) return error;
    if (
      APICallError.isInstance(error) &&
      error.statusCode === UPSTREAM_BUSY_STATUS
    )
      return new AppError(
        UPSTREAM_BUSY_STATUS,
        "UPSTREAM_BUSY",
        "答疑服务繁忙，请稍后重试这道题",
      );
    visited.add(error);
    error =
      "lastError" in error
        ? error.lastError
        : "cause" in error
          ? error.cause
          : undefined;
  }
  return undefined;
}

// Pi 1.4's EventStream iterator has no return cleanup, including its Models lazy wrapper.
// Race outstanding next() calls so abandoning a stalled stream settles immediately.
function cancelOnReturn(
  stream: AssistantMessageEventStream,
  cancel: () => void,
): AssistantMessageEventStream {
  const iterate = stream[Symbol.asyncIterator].bind(stream);
  stream[Symbol.asyncIterator] = () => {
    const source = iterate();
    let stopped = false;
    let close!: (value: IteratorResult<AssistantMessageEvent>) => void;
    const closed = new Promise<IteratorResult<AssistantMessageEvent>>(
      (resolve) => {
        close = resolve;
      },
    );
    const stop = () => {
      if (!stopped) {
        stopped = true;
        cancel();
        close({ done: true, value: undefined });
      }
    };
    return {
      next: () =>
        stopped
          ? Promise.resolve({ done: true as const, value: undefined })
          : Promise.race([source.next(), closed]),
      return: async () => {
        stop();
        return { done: true as const, value: undefined };
      },
      throw: async (error: unknown) => {
        stop();
        throw error;
      },
    };
  };
  return stream;
}

// The SDK owns the retry count and exponential backoff, but ignores Retry-After
// values of 60s or more. Apply the provider's minimum on the next actual attempt.
function respectBusyDelay(model: LanguageModel): LanguageModel {
  if (typeof model === "string" || model.specificationVersion !== "v4")
    return model;
  let notBefore = 0;
  let jitterOnRetry = false;
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      async wrapStream({ doStream, params }) {
        if (jitterOnRetry) {
          jitterOnRetry = false;
          await delay(Math.random() * BUSY_RETRY_JITTER_MAX_MS, undefined, {
            signal: params.abortSignal,
          });
        }
        while (notBefore > Date.now()) {
          await delay(
            Math.min(notBefore - Date.now(), MAX_BUSY_WAIT_SLICE_MS),
            undefined,
            {
              signal: params.abortSignal,
            },
          );
        }
        try {
          return await doStream();
        } catch (error) {
          if (
            APICallError.isInstance(error) &&
            error.statusCode === UPSTREAM_BUSY_STATUS
          ) {
            const headers = error.responseHeaders;
            const milliseconds = headers?.["retry-after-ms"];
            const value = headers?.["retry-after"];
            const seconds =
              value && /^\d+(?:\.\d+)?$/.test(value)
                ? Number(value)
                : undefined;
            const wait =
              milliseconds && Number.isFinite(Number(milliseconds))
                ? Number(milliseconds)
                : seconds !== undefined
                  ? seconds * MILLISECONDS_PER_SECOND
                  : value
                    ? Date.parse(value) - Date.now()
                    : 0;
            jitterOnRetry = !milliseconds && !value;
            notBefore =
              Date.now() + (Number.isFinite(wait) ? Math.max(0, wait) : 0);
          }
          throw error;
        }
      },
    },
  });
}

function streamModel(
  model: LanguageModel,
  requestedModel: string | undefined,
  ref: Model<Api>,
  context: TranscriptContext,
  options?: StreamOptions,
  tools?: ToolSet,
  onRetry?: () => void,
  effort?: RequestedEffort,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const message = initialMessage(ref);
  const controller = new AbortController();
  let ended = false;
  const cleanup = () => options?.signal?.removeEventListener("abort", abort);
  function fail(error: unknown, aborted = false) {
    if (ended) return;
    ended = true;
    cleanup();
    message.stopReason = aborted ? "aborted" : "error";
    const mapped = appError(error);
    message.errorMessage =
      mapped?.message ??
      (error instanceof Error ? error.message : String(error));
    if (mapped) {
      message.code = mapped.code;
      message.status = mapped.status;
    }
    stream.push({ type: "error", reason: message.stopReason, error: message });
    stream.end();
  }
  function abort() {
    if (ended) return;
    const error =
      options?.signal?.reason ??
      new DOMException("Generation cancelled", "AbortError");
    fail(error, true);
    controller.abort(error);
  }
  options?.signal?.addEventListener("abort", abort, { once: true });
  cancelOnReturn(stream, abort);
  if (options?.signal?.aborted) {
    abort();
    return stream;
  }

  async function run() {
    try {
      const messages = mergeAnswers(toMessages(context));
      const detail = await prepareChatImages(messages, controller.signal);
      const availableTools = detail
        ? { ...tools, inspect_chat_photo: detail }
        : tools;
      let calledThisStep = false;
      const result = streamText({
        model: respectBusyDelay(model),
        messages,
        ...(availableTools
          ? {
              tools: availableTools,
              stopWhen: stepCountIs(8),
            }
          : {}),
        prepareStep: ({ stepNumber, messages }) => {
          calledThisStep = false;
          return {
            messages: detail ? attachPhotoDetails(messages) : undefined,
            ...(availableTools &&
              stepNumber >= 7 && { toolChoice: "none" as const }),
          };
        },
        onLanguageModelCallStart: () => {
          if (calledThisStep) onRetry?.();
          calledThisStep = true;
        },
        allowSystemInMessages: true,
        abortSignal: controller.signal,
        providerOptions: callLabel("chat", requestedModel, undefined, effort),
        temperature: options?.temperature,
        maxOutputTokens: options?.maxTokens,
        maxRetries: options?.maxRetries ?? 0,
        onError: () => {
          /* Errors are consumed from fullStream and mapped below. */
        },
      });
      stream.push({ type: "start", partial: message });
      const textIndices = new Map<string, number>();
      let finishReason: string | undefined;
      for await (const part of result.fullStream) {
        if (ended) break;
        switch (part.type) {
          case "text-start": {
            const contentIndex = message.content.length;
            textIndices.set(part.id, contentIndex);
            message.content.push({ type: "text", text: "" });
            stream.push({ type: "text_start", contentIndex, partial: message });
            break;
          }
          case "text-delta": {
            const contentIndex = textIndices.get(part.id);
            const content =
              contentIndex === undefined
                ? undefined
                : message.content[contentIndex];
            if (contentIndex === undefined || content?.type !== "text")
              throw new Error("Text delta has no matching text start");
            content.text += part.text;
            stream.push({
              type: "text_delta",
              contentIndex,
              delta: part.text,
              partial: message,
            });
            break;
          }
          case "text-end": {
            const contentIndex = textIndices.get(part.id);
            const content =
              contentIndex === undefined
                ? undefined
                : message.content[contentIndex];
            if (contentIndex !== undefined && content?.type === "text")
              stream.push({
                type: "text_end",
                contentIndex,
                content: content.text,
                partial: message,
              });
            break;
          }
          case "reasoning-delta":
            // Durable persists partial.content. Reasoning is an ephemeral client event only;
            // -1 deliberately denotes that there is no persisted content block to index.
            stream.push({
              type: "thinking_delta",
              contentIndex: -1,
              delta: part.text,
              partial: message,
            });
            break;
          case "tool-input-start":
          case "tool-call":
          case "tool-result":
          case "tool-error":
            if (!availableTools)
              throw new Error("Tutoring tool calls are not supported");
            break;
          case "error":
            throw part.error;
          case "abort":
            abort();
            break;
          case "finish":
            finishReason = part.finishReason;
            message.usage = toUsage(part.totalUsage);
            break;
        }
      }
      if (ended) return;
      if (finishReason !== "stop")
        throw new Error(
          `Tutoring generation ended without stop (${finishReason ?? "eof"})`,
        );
      if (
        !message.content.some(
          (part) => part.type === "text" && part.text.trim(),
        )
      )
        throw new Error("Tutoring generation returned an empty answer");
      ended = true;
      cleanup();
      message.stopReason = "stop";
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
    } catch (error) {
      fail(error, controller.signal.aborted);
      controller.abort(error);
    }
  }
  void run();
  return stream;
}

/** Open a new factory per durable generation/turn to capture the requested router choice. */
export function createTutoringModels(
  model: LanguageModel,
  requestedModel?: string,
  tools?: ToolSet,
  onRetry?: () => void,
  effort?: RequestedEffort,
): Models {
  const providerStream: ProviderStreams["stream"] = (ref, context, options) =>
    streamModel(
      model,
      requestedModel,
      ref,
      context,
      options,
      tools,
      onRetry,
      effort,
    );
  const models = createModels();
  models.setProvider(
    createProvider({
      id: MODEL_REF.provider,
      models: [TUTOR_MODEL],
      api: { stream: providerStream, streamSimple: providerStream },
      auth: {
        apiKey: {
          name: "Existing AI SDK router",
          resolve: async () => ({ auth: {} }),
        },
      },
    }),
  );
  function request(
    ref: Model<Api>,
    signal: AbortSignal | undefined,
    start: (signal: AbortSignal) => AssistantMessageEventStream,
  ) {
    // Skip async auth setup for a request that was already cancelled.
    if (signal?.aborted) {
      const cancelled = createAssistantMessageEventStream();
      const message = initialMessage(ref);
      message.stopReason = "aborted";
      message.errorMessage = "Generation cancelled";
      cancelled.push({ type: "error", reason: "aborted", error: message });
      cancelled.end();
      return cancelled;
    }
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const stream = start(controller.signal);
    const push = stream.push.bind(stream);
    stream.push = (event) => {
      // Pi's async auth wrapper reports every setup failure as error, including abort.
      if (event.type === "error" && controller.signal.aborted) {
        event.reason = "aborted";
        event.error.stopReason = "aborted";
      }
      push(event);
    };
    void stream
      .result()
      .then(() => signal?.removeEventListener("abort", abort));
    return cancelOnReturn(stream, () =>
      controller.abort(
        new DOMException("Consumer left the stream", "AbortError"),
      ),
    );
  }
  const stream = models.stream.bind(models);
  const streamSimple = models.streamSimple.bind(models);
  models.stream = (ref, context, options) =>
    request(ref, options?.signal, (signal) =>
      stream(ref, context, Object.assign({}, options, { signal })),
    );
  models.streamSimple = (ref, context, options) =>
    request(ref, options?.signal, (signal) =>
      streamSimple(ref, context, { ...options, signal }),
    );
  return models;
}
