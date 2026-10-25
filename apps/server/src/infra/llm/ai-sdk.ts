import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { RetryError } from "ai";
import type { FilePart, TextStreamPart, ToolSet } from "ai";
import { AppError } from "../../http/errors";

export function rethrowModelAppError(error: unknown): void {
  const lastError = RetryError.isInstance(error) ? error.lastError : error;
  if (lastError instanceof AppError) throw lastError;
}

interface ChatModelOptions {
  apiKey: string;
  baseURL: string;
  model: string;
  requestOverrides?: Record<string, unknown>;
}

// 用标准的 chat completions 协议接入：阿里云百炼、豆包、智谱、New API 等网关都支持。
// 业务模块只依赖 AI SDK 的 LanguageModel，换厂商只改这里。
export function createChatModel({
  apiKey,
  baseURL,
  model,
  requestOverrides,
}: ChatModelOptions) {
  return createOpenAICompatible({
    name: "llm",
    apiKey,
    baseURL,
    transformRequestBody: (body) => {
      // OpenAI reasoning models reject the legacy cap used by compatible providers.
      let next = body;
      if (
        /^(?:gpt-[5-9](?:[.-]|$)|o[134](?:-|$))/.test(model) &&
        body.max_tokens !== undefined
      ) {
        const { max_tokens, ...rest } = body;
        next = { ...rest, max_completion_tokens: max_tokens };
      }
      // Model-level requestOverrides merge last and win ties (thinking, reasoning_effort, ...).
      return requestOverrides ? { ...next, ...requestOverrides } : next;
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

// 把 streamText 的完整事件流转成按类型区分的文字片段，并且先等到第一段输出再返回。
// AI SDK 的 textStream 遇到模型报错时只会静默结束，所以这里读带 error 事件的完整流：
// 第一段输出之前出错就抛出，调用方还能返回正常的错误状态码；之后出错在迭代时抛出。
// reasoning 为 true 时思考过程也算输出，第一段思考就返回；上游没开思考时只有正文
export function startPieceStream(
  stream: AsyncIterable<TextStreamPart<ToolSet>>,
  signal: AbortSignal | undefined,
  { reasoning }: { reasoning: boolean },
): Promise<AsyncIterableIterator<StreamPiece>> {
  return startModelStream(stream, signal, (part) =>
    part.type === "text-delta"
      ? { type: "text", text: part.text }
      : reasoning && part.type === "reasoning-delta"
        ? { type: "reasoning", text: part.text }
        : undefined,
  );
}

async function startModelStream<T>(
  stream: AsyncIterable<TextStreamPart<ToolSet>>,
  signal: AbortSignal | undefined,
  select: (part: TextStreamPart<ToolSet>) => T | undefined,
): Promise<AsyncIterableIterator<T>> {
  const iterator = stream[Symbol.asyncIterator]();
  let finished = false;
  let finishRead!: () => void;
  const stopped = new Promise<IteratorResult<TextStreamPart<ToolSet>>>(
    (resolve) => {
      finishRead = () => resolve({ done: true, value: undefined });
    },
  );

  function cleanup() {
    if (finished) return;
    finished = true;
    finishRead();
    signal?.removeEventListener("abort", onAbort);
    // An async generator's return may wait behind a stalled next(). Start cleanup
    // without letting an uncooperative source hold the HTTP operation open.
    try {
      void Promise.resolve(iterator.return?.()).catch(() => {});
    } catch {}
  }

  function onAbort() {
    cleanup();
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();

  async function nextText(): Promise<IteratorResult<T>> {
    while (!finished) {
      signal?.throwIfAborted();
      // Promise.race observes both outcomes, including a late source rejection.
      const next = await Promise.race([iterator.next(), stopped]);
      signal?.throwIfAborted();
      if (next.done || finished) break;
      const part = next.value;
      const value = select(part);
      if (value !== undefined) return { done: false, value };
      if (part.type === "error") throw part.error;
      if (part.type === "abort") throw new Error("模型输出被中断");
    }
    signal?.throwIfAborted();
    cleanup();
    return { done: true, value: undefined };
  }

  let first: IteratorResult<T> | undefined;
  try {
    first = await nextText();
  } catch (err) {
    cleanup();
    throw err;
  }

  const chunks: AsyncIterableIterator<T> = {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      try {
        if (finished) return { done: true, value: undefined };
        if (first) {
          const result = first;
          first = undefined;
          return result;
        }
        return await nextText();
      } catch (err) {
        cleanup();
        throw err;
      }
    },
    async return() {
      cleanup();
      return { done: true, value: undefined };
    },
    async throw(err) {
      cleanup();
      throw err;
    },
  };
  return chunks;
}
