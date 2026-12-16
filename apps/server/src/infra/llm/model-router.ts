import type { wrapLanguageModel } from "ai";
import { AppError } from "../../http/errors";
import { taskOperations, type ReasoningEffort } from "@ai-tutor/shared";
import type { ModelCandidate, ModelSettingsStore } from "./model-settings";

type Model = ReturnType<typeof wrapLanguageModel>;
type CallOptions = Parameters<Model["doStream"]>[0];
type StreamResult = Awaited<ReturnType<Model["doStream"]>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

// 已经套好输出上限和调用记录的模型，key 是配置里的 id
export type RoutedModels = Map<string, Model>;

const timeoutError = () =>
  new DOMException("首字等待超时，切换备用模型", "TimeoutError");

// 调用方传入的标注里带上这是第几个尝试，调用记录据此统计兜底次数
function attemptOptions(
  params: CallOptions,
  attempt: number,
  effort?: ReasoningEffort,
): CallOptions {
  return {
    ...params,
    providerOptions: {
      ...params.providerOptions,
      ...(effort && {
        llm: { ...params.providerOptions?.llm, reasoningEffort: effort },
      }),
      aiTutor: { ...params.providerOptions?.aiTutor, attempt },
    },
  };
}

// 本地校验、认证、协议/策略拒绝和取消失败都停止；仅已知的上游故障允许兜底。
function canFallback(error: unknown, signal: AbortSignal | undefined) {
  if (signal?.aborted) return false;
  if (!(error instanceof AppError)) return true;
  switch (error.code) {
    case "OPENAGENT_NETWORK_ERROR":
    case "OPENAGENT_HTTP_ERROR":
    case "OPENAGENT_STREAM_ERROR":
    case "OPENAGENT_INCOMPLETE_STREAM":
      return true;
    default:
      return false;
  }
}

// 调用方指定了模型时只用它：不在已启用列表里直接拒绝，不调用任何模型
function plan(
  params: CallOptions,
  settings: ModelSettingsStore,
): ModelCandidate[] {
  const label = params.providerOptions?.aiTutor;
  const task = taskOperations.find(
    (operation) => operation === label?.operation,
  );
  const requested =
    label?.model ??
    (task === "title" && !settings.get().taskRoutes?.title
      ? label?.chatModel
      : undefined);
  const enabled = settings.candidates(task);
  if (!enabled.length)
    throw new AppError(503, "MODEL_UNAVAILABLE", "答疑模型暂不可用");
  if (typeof requested !== "string") return enabled;
  const candidate = enabled.find((entry) => entry.id === requested);
  if (!candidate)
    throw new AppError(
      400,
      "MODEL_UNAVAILABLE",
      "所选模型不可用，请换一个模型或不指定模型",
    );
  return [candidate];
}

// 按管理员设置的优先级依次尝试已启用的模型。只在出第一个字之前切换：
// 调用失败、流里先出现错误，或流式调用超过设定秒数仍没有首字（正文或思考）。
// 已经开始输出后不再切换，否则回答会接不上。
export function createModelRouter(options: {
  models: RoutedModels;
  settings: ModelSettingsStore;
  supportedUrls?: Model["supportedUrls"];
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
    // OpenAgent 校验文件输入；其它服务商仍使用 SDK 的内联图片处理。
    supportedUrls: options.supportedUrls ?? {},

    async doGenerate(params) {
      const candidates = plan(params, settings);
      let lastError: unknown;
      for (const [index, { id, reasoningEffort }] of candidates.entries()) {
        params.abortSignal?.throwIfAborted();
        try {
          return await model(id).doGenerate(
            attemptOptions(params, index + 1, reasoningEffort),
          );
        } catch (error) {
          if (!canFallback(error, params.abortSignal)) throw error;
          lastError = error;
        }
      }
      throw lastError;
    },

    async doStream(params) {
      const candidates = plan(params, settings);
      const waitMs = settings.get().fallbackAfterSeconds * 1000;
      let lastError: unknown;
      for (const [index, { id, reasoningEffort }] of candidates.entries()) {
        params.abortSignal?.throwIfAborted();
        const last = index === candidates.length - 1;
        const outcome = await attemptStream(
          model(id),
          attemptOptions(params, index + 1, reasoningEffort),
          last || waitMs <= 0 ? 0 : waitMs,
          last,
        );
        if (outcome.result) return outcome.result;
        if (!canFallback(outcome.error, params.abortSignal) || last)
          throw outcome.error;
        lastError = outcome.error;
      }
      throw lastError;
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
  const abandon = async (reason: unknown): Promise<Outcome> => {
    clearTimeout(timer);
    // 先确认服务商清理完成，取消失败不能被首字超时或原始错误掩盖。
    try {
      await reader?.cancel(reason);
    } catch (error) {
      return { error };
    } finally {
      attempt.abort(reason);
      release();
    }
    return { error: reason };
  };

  try {
    const started = Promise.resolve(
      model.doStream({ ...params, abortSignal: attempt.signal }),
    );
    const first = await race(started);
    if (first === "timeout") {
      const reason = timeoutError();
      // Generic providers may never finish startup, so do not wait for them here.
      // OpenAgent checks this abort before returning a stream or starting inference;
      // once its stream exists, abandon awaits confirmed remote cancellation.
      void started.then((late) => late.stream.cancel(reason)).catch(() => {});
      return abandon(reason);
    }
    reader = first.stream.getReader();
    const buffered: StreamPart[] = [];
    for (;;) {
      const next = await race(reader.read());
      if (next === "timeout") {
        const reason = timeoutError();
        return abandon(reason);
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
        return abandon(part.error);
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
    return abandon(error);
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
