import type { wrapLanguageModel } from "ai";
import { AppError } from "../../http/errors";
import type { ModelSettingsStore } from "./model-settings";

type Model = ReturnType<typeof wrapLanguageModel>;
type CallOptions = Parameters<Model["doStream"]>[0];
type StreamResult = Awaited<ReturnType<Model["doStream"]>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

// 已经套好单模型额度、全局额度和调用记录的模型，key 是配置里的 id
export type RoutedModels = Map<string, Model>;

const timeoutError = () =>
  new DOMException("首字等待超时，切换备用模型", "TimeoutError");

// 调用方传入的标注里带上这是第几个尝试，调用记录据此统计兜底次数
function attemptOptions(params: CallOptions, attempt: number): CallOptions {
  return {
    ...params,
    providerOptions: {
      ...params.providerOptions,
      aiTutor: { ...params.providerOptions?.aiTutor, attempt },
    },
  };
}

// 全局额度用完、调用方取消时直接停止；其他失败（含单模型额度）都换下一个模型
function canFallback(error: unknown, signal: AbortSignal | undefined) {
  if (signal?.aborted) return false;
  return !(error instanceof AppError) || error.code === "LLM_MODEL_DAILY_LIMIT";
}

// 调用方指定了模型时只用它：不在已启用列表里直接拒绝，不占用额度
function plan(params: CallOptions, settings: ModelSettingsStore): string[] {
  const requested = params.providerOptions?.aiTutor?.model;
  const enabled = settings.candidates();
  if (typeof requested !== "string") return enabled;
  if (!enabled.includes(requested))
    throw new AppError(
      400,
      "MODEL_UNAVAILABLE",
      "所选模型不可用，请换一个模型或不指定模型",
    );
  return [requested];
}

function finalError(error: unknown): unknown {
  if (error instanceof AppError && error.code === "LLM_MODEL_DAILY_LIMIT")
    return new AppError(
      429,
      "LLM_DAILY_LIMIT",
      "今日 AI 用量已达上限，请明天再试",
    );
  return error;
}

// 按管理员设置的优先级依次尝试已启用的模型。只在出第一个字之前切换：
// 调用失败、流里先出现错误，或流式调用超过设定秒数仍没有首字（正文或思考）。
// 已经开始输出后不再切换，否则回答会接不上。
export function createModelRouter(options: {
  models: RoutedModels;
  settings: ModelSettingsStore;
}): Model {
  const { models, settings } = options;
  const model = (id: string) => {
    const found = models.get(id);
    if (!found) throw new Error(`unknown model ${id}`);
    return found;
  };

  return {
    specificationVersion: "v4",
    provider: "ai-tutor-router",
    modelId: "router",
    // 图片都以 base64 发送，不需要服务商直接拉取 URL
    supportedUrls: {},

    async doGenerate(params) {
      const ids = plan(params, settings);
      let lastError: unknown;
      for (const [index, id] of ids.entries()) {
        params.abortSignal?.throwIfAborted();
        try {
          return await model(id).doGenerate(attemptOptions(params, index + 1));
        } catch (error) {
          if (!canFallback(error, params.abortSignal)) throw error;
          lastError = error;
        }
      }
      throw finalError(lastError);
    },

    async doStream(params) {
      const ids = plan(params, settings);
      const waitMs = settings.get().fallbackAfterSeconds * 1000;
      let lastError: unknown;
      for (const [index, id] of ids.entries()) {
        params.abortSignal?.throwIfAborted();
        const last = index === ids.length - 1;
        const outcome = await attemptStream(
          model(id),
          attemptOptions(params, index + 1),
          last || waitMs <= 0 ? 0 : waitMs,
          last,
        );
        if (outcome.result) return outcome.result;
        if (!canFallback(outcome.error, params.abortSignal) || last)
          throw finalError(outcome.error);
        lastError = outcome.error;
      }
      throw finalError(lastError);
    },
  };
}

type Outcome = { result: StreamResult } | { result?: never; error: unknown };

// 一次尝试：等到首个输出、错误或超时。成功时把已读到的开头部分原样补回流里。
async function attemptStream(
  model: Model,
  params: CallOptions,
  waitMs: number,
  last: boolean,
): Promise<Outcome> {
  const caller = params.abortSignal;
  const attempt = new AbortController();
  const forward = () => attempt.abort(caller?.reason);
  caller?.addEventListener("abort", forward, { once: true });
  if (caller?.aborted) forward();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    caller?.removeEventListener("abort", forward);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired =
    waitMs > 0
      ? new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), waitMs);
        })
      : undefined;
  const race = <T>(promise: Promise<T>) =>
    expired ? Promise.race([promise, expired]) : promise;

  let reader: ReadableStreamDefaultReader<StreamPart> | undefined;
  const abandon = async (reason: unknown) => {
    clearTimeout(timer);
    // 先取消读取（调用记录据此记为超时或失败），再中止服务商请求
    await reader?.cancel(reason).catch(() => {});
    attempt.abort(reason);
    release();
  };

  try {
    const started = Promise.resolve(
      model.doStream({ ...params, abortSignal: attempt.signal }),
    );
    const first = await race(started);
    if (first === "timeout") {
      const reason = timeoutError();
      // 迟到的结果也要关掉，避免服务商连接一直挂着
      void started.then((late) => late.stream.cancel(reason)).catch(() => {});
      await abandon(reason);
      return { error: reason };
    }
    reader = first.stream.getReader();
    const buffered: StreamPart[] = [];
    for (;;) {
      const next = await race(reader.read());
      if (next === "timeout") {
        const reason = timeoutError();
        await abandon(reason);
        return { error: reason };
      }
      if (next.done) {
        clearTimeout(timer);
        return {
          result: { ...first, stream: replay(buffered, reader, release, true) },
        };
      }
      const part = next.value;
      // 最后一个模型的错误交给下游按原来的方式处理
      if (part.type === "error" && !last) {
        await abandon(part.error);
        return { error: part.error };
      }
      buffered.push(part);
      if (
        part.type === "text-delta" ||
        part.type === "reasoning-delta" ||
        part.type === "error" ||
        part.type === "finish"
      ) {
        clearTimeout(timer);
        return {
          result: { ...first, stream: replay(buffered, reader, release) },
        };
      }
    }
  } catch (error) {
    await abandon(error);
    return { error };
  }
}

function replay(
  buffered: StreamPart[],
  reader: ReadableStreamDefaultReader<StreamPart>,
  release: () => void,
  done = false,
): ReadableStream<StreamPart> {
  let index = 0;
  return new ReadableStream<StreamPart>({
    async pull(controller) {
      if (index < buffered.length) {
        controller.enqueue(buffered[index++]!);
        return;
      }
      if (done) {
        release();
        controller.close();
        return;
      }
      try {
        const next = await reader.read();
        if (next.done) {
          release();
          controller.close();
        } else controller.enqueue(next.value);
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });
}
