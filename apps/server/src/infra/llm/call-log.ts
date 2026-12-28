import type {
  LlmCall,
  LlmCallStatus,
  LlmModelStats,
  LlmOperation,
  LlmUsageStats,
  RequestedEffort,
} from "@ai-tutor/shared";
import { APICallError, RetryError } from "ai";
import type { LanguageModelMiddleware } from "ai";
import type { Database } from "../db/database";
import { AppError } from "../../http/errors";

export const CALL_LOG_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** The prune cadence is one hour. */
const PRUNE_INTERVAL_MS = HOUR_MS;
const STATS_ROW_LIMIT = 200_000;
const RECENT_LIMIT = 50;
const DEFAULT_ATTEMPT = 1;
const P50 = 0.5;
const P90 = 0.9;

// 调用方用 providerOptions.aiTutor 标注用途；model 表示只用指定的模型，不自动切换。
// openai-compatible 只读取自己的命名空间（llm），这个标注不会发给模型服务商。
export function callLabel(
  operation: LlmOperation,
  model?: string,
  attempt = DEFAULT_ATTEMPT,
  // 调用方为这一轮指定的思考强度，优先于任务路由
  effort?: RequestedEffort,
) {
  return {
    aiTutor: {
      operation,
      attempt,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    },
  };
}

export interface CallLogEntry {
  at: number;
  operation: string;
  modelId: string;
  model: string;
  mode: "generate" | "stream";
  status: LlmCallStatus;
  error: string;
  attempt: number;
  firstOutputMs: number | null;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface CallLog {
  /** Queues the write; recording failures never affect the student's request. */
  record(entry: CallLogEntry): void;
  /** Resolves once every queued write has settled (tests and shutdown). */
  flush(): Promise<void>;
  stats(hours: number): Promise<LlmUsageStats>;
}

interface Row {
  at: number;
  operation: string;
  model_id: string;
  model: string;
  mode: "generate" | "stream";
  status: LlmCallStatus;
  error: string;
  attempt: number;
  first_output_ms: number | null;
  duration_ms: number;
  input_tokens: number | null;
  output_tokens: number | null;
}

// 只记录调用元数据：时间、用途、模型、耗时、token 数和错误分类。
// 题目、图片和回答都不落库。
export function createCallLog(options: {
  db: Database;
  now?: () => number;
}): CallLog {
  const { db } = options;
  const now = options.now ?? Date.now;
  let nextPrune = 0;
  const pending = new Set<Promise<void>>();

  const write = async (entry: CallLogEntry) => {
    await db.run(
      `INSERT INTO llm_calls(at,operation,model_id,model,
    mode,status,error,attempt,first_output_ms,duration_ms,input_tokens,output_tokens)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        entry.at,
        entry.operation,
        entry.modelId,
        entry.model,
        entry.mode,
        entry.status,
        entry.error,
        entry.attempt,
        entry.firstOutputMs,
        entry.durationMs,
        entry.inputTokens,
        entry.outputTokens,
      ],
    );
    if (entry.at >= nextPrune) {
      nextPrune = entry.at + PRUNE_INTERVAL_MS;
      await db.run("DELETE FROM llm_calls WHERE at < $1", [
        entry.at - CALL_LOG_RETENTION_DAYS * DAY_MS,
      ]);
    }
  };

  return {
    record(entry) {
      // 记录失败不能影响学生的请求
      const task = write(entry).catch((error) =>
        console.error("llm call log: write failed", error),
      );
      pending.add(task);
      void task.finally(() => pending.delete(task));
    },
    async flush() {
      await Promise.all([...pending]);
    },
    async stats(hours) {
      const time = now();
      const since = time - hours * HOUR_MS;
      const rows = await db.query<Row>(
        `SELECT * FROM llm_calls WHERE at >= $1 ORDER BY at, id LIMIT ${STATS_ROW_LIMIT}`,
        [since],
      );
      const recent = await db.query<Row>(
        `SELECT * FROM llm_calls ORDER BY id DESC LIMIT ${RECENT_LIMIT}`,
      );
      return {
        hours,
        since: new Date(since).toISOString(),
        retentionDays: CALL_LOG_RETENTION_DAYS,
        models: modelStats(rows),
        operations: [...group(rows, (row) => row.operation)].map(
          ([operation, items]) => ({
            operation,
            calls: items.length,
            errors: items.filter((row) => row.status === "error").length,
          }),
        ),
        recent: recent.map(toCall),
      };
    },
  };
}

function group<T>(rows: Row[], key: (row: Row) => T): Map<T, Row[]> {
  const groups = new Map<T, Row[]>();
  for (const row of rows) {
    const items = groups.get(key(row));
    if (items) items.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}

function modelStats(rows: Row[]): LlmModelStats[] {
  return [...group(rows, (row) => row.model_id)].map(([modelId, items]) => {
    // 只用成功调用算耗时，失败的快速返回会让耗时显得偏低
    const ok = items.filter((row) => row.status === "ok");
    const firstOutput = ok
      .map((row) => row.first_output_ms)
      .filter((value): value is number => value !== null);
    const durations = ok.map((row) => row.duration_ms);
    return {
      modelId,
      model: items[items.length - 1]!.model,
      calls: items.length,
      ok: ok.length,
      errors: items.filter((row) => row.status === "error").length,
      cancelled: items.filter((row) => row.status === "cancelled").length,
      fallbacks: items.filter((row) => row.attempt > 1).length,
      firstOutputP50Ms: percentile(firstOutput, P50),
      firstOutputP90Ms: percentile(firstOutput, P90),
      durationP50Ms: percentile(durations, P50),
      durationP90Ms: percentile(durations, P90),
      inputTokens: sum(items.map((row) => row.input_tokens)),
      outputTokens: sum(items.map((row) => row.output_tokens)),
    };
  });
}

// 最近秩法：样本少时也返回真实出现过的值
function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

function sum(values: (number | null)[]): number {
  return values.reduce<number>((total, value) => total + (value ?? 0), 0);
}

function toCall(row: Row): LlmCall {
  return {
    at: new Date(row.at).toISOString(),
    operation: row.operation,
    modelId: row.model_id,
    model: row.model,
    mode: row.mode,
    status: row.status,
    error: row.error,
    attempt: row.attempt,
    firstOutputMs: row.first_output_ms,
    durationMs: row.duration_ms,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
  };
}

// 只保留错误类型，服务商返回的原始报错可能含请求内容，不记录
export function errorCategory(error: unknown): string {
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  if (cause instanceof AppError) return cause.code;
  if (APICallError.isInstance(cause))
    return cause.statusCode ? `http_${cause.statusCode}` : "network";
  if (cause instanceof Error && cause.name === "TimeoutError") return "timeout";
  if (cause instanceof Error && cause.name === "AbortError") return "cancelled";
  return "error";
}

type WrapStream = Parameters<
  NonNullable<LanguageModelMiddleware["wrapStream"]>
>[0];
type Params = WrapStream["params"];
type StreamPart =
  Awaited<ReturnType<WrapStream["doStream"]>>["stream"] extends ReadableStream<
    infer P
  >
    ? P
    : never;

function label(params: Params) {
  const options = params.providerOptions?.aiTutor;
  const operation =
    typeof options?.operation === "string" ? options.operation : "unknown";
  const attempt =
    typeof options?.attempt === "number" && options.attempt > 0
      ? options.attempt
      : DEFAULT_ATTEMPT;
  return { operation, attempt };
}

// 包在每个模型外面，记录这一次实际发给服务商的调用。
// 流式调用以第一段正文或思考作为首字时间，在流结束、出错或被取消时落库。
export function callLogMiddleware(options: {
  log: CallLog;
  modelId: string;
  activity?: { active: number };
  now?: () => number;
}): LanguageModelMiddleware {
  const now = options.now ?? Date.now;
  const activity = options.activity;
  return {
    specificationVersion: "v4",
    async wrapGenerate({ doGenerate, params, model }) {
      if (activity) activity.active++;
      const started = now();
      const entry = (status: LlmCallStatus, error = "") => ({
        at: started,
        ...label(params),
        modelId: options.modelId,
        model: model.modelId,
        mode: "generate" as const,
        status,
        error,
        firstOutputMs: null,
        durationMs: now() - started,
      });
      try {
        const result = await doGenerate();
        options.log.record({
          ...entry("ok"),
          inputTokens: result.usage.inputTokens.total ?? null,
          outputTokens: result.usage.outputTokens.total ?? null,
        });
        return result;
      } catch (error) {
        options.log.record({
          ...failure(error, params.abortSignal, entry),
          inputTokens: null,
          outputTokens: null,
        });
        throw error;
      } finally {
        if (activity) activity.active--;
      }
    },
    async wrapStream({ doStream, params, model }) {
      if (activity) activity.active++;
      const started = now();
      let firstOutputMs: number | null = null;
      let usage: { input: number | null; output: number | null } = {
        input: null,
        output: null,
      };
      let recorded = false;
      const entry = (status: LlmCallStatus, error = "") => ({
        at: started,
        ...label(params),
        modelId: options.modelId,
        model: model.modelId,
        mode: "stream" as const,
        status,
        error,
        firstOutputMs,
        durationMs: now() - started,
      });
      const record = (value: ReturnType<typeof entry>) => {
        if (recorded) return;
        recorded = true;
        if (activity) activity.active--;
        options.log.record({
          ...value,
          inputTokens: usage.input,
          outputTokens: usage.output,
        });
      };

      let result: Awaited<ReturnType<typeof doStream>>;
      let reader: ReadableStreamDefaultReader<StreamPart>;
      try {
        result = await doStream();
        reader = result.stream.getReader();
      } catch (error) {
        record(failure(error, params.abortSignal, entry));
        throw error;
      }
      let streamError: unknown;
      let failed = false;
      const stream = new ReadableStream<StreamPart>({
        async pull(controller) {
          try {
            const next = await reader.read();
            if (next.done) {
              record(
                failed
                  ? failure(streamError, params.abortSignal, entry)
                  : entry("ok"),
              );
              controller.close();
              return;
            }
            const part = next.value;
            if (
              firstOutputMs === null &&
              (part.type === "text-delta" || part.type === "reasoning-delta")
            )
              firstOutputMs = now() - started;
            if (part.type === "finish")
              usage = {
                input: part.usage.inputTokens.total ?? null,
                output: part.usage.outputTokens.total ?? null,
              };
            if (part.type === "error" && !failed) {
              failed = true;
              streamError = part.error;
            }
            controller.enqueue(part);
          } catch (error) {
            record(failure(error, params.abortSignal, entry));
            controller.error(error);
          }
        },
        async cancel(reason) {
          // 路由因首字超时或流里先出现错误而放弃这次调用时记为失败，其余取消不算失败
          record(
            errorCategory(reason) === "timeout"
              ? entry("error", "timeout")
              : failed
                ? failure(streamError, params.abortSignal, entry)
                : entry("cancelled", "cancelled"),
          );
          await reader.cancel(reason);
        },
      });
      return { ...result, stream };
    },
  };
}

function failure<T>(
  error: unknown,
  signal: AbortSignal | undefined,
  entry: (status: LlmCallStatus, error?: string) => T,
): T {
  if (signal?.aborted)
    return errorCategory(signal.reason) === "timeout"
      ? entry("error", "timeout")
      : entry("cancelled", "cancelled");
  const category = errorCategory(error);
  return entry(category === "cancelled" ? "cancelled" : "error", category);
}
