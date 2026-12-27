import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { getGlobalDispatcher } from "undici";
import { RetryError, wrapLanguageModel } from "ai";
import type { FilePart } from "ai";
import { AppError } from "../../http/errors";
import { gptEffort, isGpt6, isGptText, isMiniMaxM4 } from "./reasoning";

export function rethrowModelAppError(error: unknown): void {
  const lastError = RetryError.isInstance(error) ? error.lastError : error;
  if (lastError instanceof AppError) throw lastError;
}

interface ChatModelOptions {
  apiKey: string;
  baseURL: string;
  model: string;
  requestOverrides?: Record<string, unknown>;
  responseTimeoutMs?: number;
}

function outputLimit(budget: unknown, overrides?: Record<string, unknown>) {
  const limits = [
    budget,
    overrides?.max_tokens,
    overrides?.max_completion_tokens,
    overrides?.max_output_tokens,
  ].filter(
    (value): value is number =>
      typeof value === "number" && Number.isSafeInteger(value) && value > 0,
  );
  return limits.length ? Math.min(...limits) : undefined;
}

// Select the wire protocol by the upstream model, independently of profile IDs
// and the gateway address shared by GPT and Chat Completions providers.
export function createChatModel({
  apiKey,
  baseURL,
  model,
  requestOverrides,
  responseTimeoutMs,
}: ChatModelOptions) {
  // Preserve the process's transport and proxy. A full worksheet can take more
  // than Node fetch's default five minutes before the provider sends headers.
  const dispatcher = responseTimeoutMs
    ? getGlobalDispatcher().compose(
        (dispatch) => (options, handler) =>
          dispatch(
            {
              ...options,
              headersTimeout: responseTimeoutMs,
              bodyTimeout: responseTimeoutMs,
            },
            handler,
          ),
      )
    : undefined;
  const connection = {
    apiKey,
    baseURL,
    ...(dispatcher && {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        const options = { ...init, dispatcher };
        return fetch(input, options);
      },
    }),
  };
  if (isGptText(model)) {
    const defaults = requestOverrides ?? {};
    return wrapLanguageModel({
      model: createOpenAI(connection).responses(model),
      middleware: {
        specificationVersion: "v4",
        async transformParams({ params }) {
          return {
            ...params,
            temperature: undefined,
            topP: undefined,
            maxOutputTokens: outputLimit(params.maxOutputTokens, defaults),
            // Some tutoring tools have optional arguments. Responses otherwise
            // makes all properties required when normalizing function schemas.
            tools: params.tools?.map((tool) =>
              tool.type === "function"
                ? { ...tool, strict: tool.strict ?? false }
                : tool,
            ),
            providerOptions: {
              ...params.providerOptions,
              openai: {
                // The next tool step may run on another gateway account. Let
                // the SDK replay items instead of referencing stored responses.
                store: false,
                ...(isGpt6(model) && { forceReasoning: true }),
                reasoningEffort: gptEffort(
                  model,
                  defaults,
                  params.providerOptions?.llm?.reasoningEffort,
                ),
                ...(typeof defaults.parallel_tool_calls === "boolean" && {
                  parallelToolCalls: defaults.parallel_tool_calls,
                }),
                ...(typeof defaults.service_tier === "string" && {
                  serviceTier: defaults.service_tier,
                }),
              },
            },
          };
        },
      },
    });
  }
  return createOpenAICompatible({
    ...connection,
    name: "llm",
    // Some providers (MiniMax) send stream usage only when asked via
    // stream_options.include_usage; without it streamed calls log no tokens.
    includeUsage: true,
    transformRequestBody: (body) => {
      const {
        max_tokens,
        max_completion_tokens,
        max_output_tokens,
        ...request
      } = {
        ...body,
        ...requestOverrides,
      };
      if (body.reasoning_effort !== undefined)
        request.reasoning_effort = body.reasoning_effort;
      // The SDK's max_tokens already includes the global and per-call limits.
      // A profile can tighten it, regardless of the spelling used by the gateway.
      const limit = outputLimit(body.max_tokens, {
        max_tokens,
        max_completion_tokens,
        max_output_tokens,
      });
      // Non-text GPT variants still use the original Chat token field.
      const field =
        isMiniMaxM4(model) ||
        /^(?:gpt-[5-9](?:[.-]|$)|o[134](?:-|$))/.test(model)
          ? "max_completion_tokens"
          : "max_tokens";
      return limit ? { ...request, [field]: limit } : request;
    },
  }).chatModel(model);
}

// 前端传来的是 data URL（已由 shared 里的 schema 校验过格式）
export function imagePart(dataUrl: string): FilePart {
  const match = dataUrl.match(/^data:(image\/[a-z]+);base64,(.*)$/s);
  if (!match) throw new Error("不是 base64 图片 data URL");
  return { type: "file", mediaType: match[1], data: match[2] };
}

export interface StreamPiece {
  type: "reasoning" | "text";
  text: string;
}

const FLUSH = Symbol("flush");
export const DEFAULT_STREAM_EVENT_FLUSH_MS = 50;

// Provider deltas are often 1-3 characters, so one event per delta makes NDJSON ~10x the text.
// The first piece passes through so output starts at once; later same-type pieces merge until
// maxBytes accumulate or flushMs pass since the first buffered one. A type switch, stream end
// or error always flushes. flushMs 0 keeps per-delta.
export function coalescePieces(
  pieces: AsyncIterable<StreamPiece>,
  { flushMs, maxBytes = 256 }: { flushMs: number; maxBytes?: number },
): AsyncIterable<StreamPiece> {
  if (flushMs <= 0) return pieces;
  return (async function* () {
    const iterator = pieces[Symbol.asyncIterator]();
    let pending: Promise<IteratorResult<StreamPiece>> | undefined;
    let started = false;
    let buffer: StreamPiece | undefined;
    let bytes = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let due = false;
    let wake: (() => void) | undefined;
    // Set while buffered text is yielded after a source error, so the error is not lost
    // if the consumer stops at that yield.
    let failure: { error: unknown } | undefined;

    function take() {
      const piece = buffer!;
      buffer = undefined;
      clearTimeout(timer);
      due = false;
      return piece;
    }

    // One short-lived promise per wait: the timer resolves only the current waiter, so
    // reactions don't pile up on a promise that lives for the whole flush window.
    function nextOrFlush(read: Promise<IteratorResult<StreamPiece>>) {
      return new Promise<IteratorResult<StreamPiece> | typeof FLUSH>(
        (resolve, reject) => {
          if (due) return resolve(FLUSH);
          wake = () => resolve(FLUSH);
          read.then(resolve, reject);
        },
      ).finally(() => {
        wake = undefined;
      });
    }

    try {
      while (true) {
        pending ??= iterator.next();
        const next = buffer ? await nextOrFlush(pending) : await pending;
        if (next === FLUSH) {
          yield take();
          continue;
        }
        pending = undefined;
        if (next.done) break;
        const piece = next.value;
        if (!started) {
          started = true;
          yield piece;
          continue;
        }
        if (buffer && buffer.type !== piece.type) yield take();
        if (buffer) {
          buffer.text += piece.text;
        } else {
          buffer = { type: piece.type, text: piece.text };
          bytes = 0;
          timer = setTimeout(() => {
            due = true;
            wake?.();
          }, flushMs);
        }
        bytes += Buffer.byteLength(piece.text);
        if (bytes >= maxBytes) yield take();
      }
      if (buffer) yield take();
    } catch (err) {
      // Text already received still reaches the client before the error is reported.
      if (buffer) {
        failure = { error: err };
        yield take();
        failure = undefined;
      }
      throw err;
    } finally {
      // A read abandoned after a timed flush already has a rejection handler from nextOrFlush.
      clearTimeout(timer);
      try {
        void Promise.resolve(iterator.return?.()).catch(() => {});
      } catch {}
      // The consumer returned at the yield above: its return() rejects with the source error.
      if (failure) throw failure.error;
    }
  })();
}
