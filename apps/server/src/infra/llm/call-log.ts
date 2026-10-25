import type {
  LlmCall,
  LlmCallStatus,
  LlmModelStats,
  LlmOperation,
  LlmUsageStats,
} from "@ai-tutor/shared";
import { APICallError, RetryError } from "ai";
import type { LanguageModelMiddleware } from "ai";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "../../http/errors";

export const CALL_LOG_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
const PRUNE_INTERVAL_MS = 3_600_000;
const STATS_ROW_LIMIT = 200_000;
const RECENT_LIMIT = 50;

// 调用方用 providerOptions.aiTutor 标注用途；model 表示只用指定的模型，不自动切换。
// openai-compatible 只读取自己的命名空间（llm），这个标注不会发给模型服务商。
export function callLabel(operation: LlmOperation, model?: string) {
  return { aiTutor: { operation, attempt: 1, ...(model ? { model } : {}) } };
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
  record(entry: CallLogEntry): void;
  stats(hours: number, dailyCallLimit: number): LlmUsageStats;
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
  db: DatabaseSync;
  now?: () => number;
}): CallLog {
  const { db } = options;
  const now = options.now ?? Date.now;
  db.exec(`CREATE TABLE IF NOT EXISTS llm_calls(
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, operation TEXT NOT NULL,
    model_id TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL,
    status TEXT NOT NULL, error TEXT NOT NULL, attempt INTEGER NOT NULL,
    first_output_ms INTEGER, duration_ms INTEGER NOT NULL,
    input_tokens INTEGER, output_tokens INTEGER
  );
  CREATE INDEX IF NOT EXISTS llm_calls_at ON llm_calls(at);`);
  const insert = db.prepare(`INSERT INTO llm_calls(at,operation,model_id,model,
    mode,status,error,attempt,first_output_ms,duration_ms,input_tokens,output_tokens)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const prune = db.prepare("DELETE FROM llm_calls WHERE at < ?");
  let nextPrune = 0;

  return {
    record(entry) {
      // 记录失败不能影响学生的请求
      try {
        insert.run(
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
        );
        if (entry.at >= nextPrune) {
          prune.run(entry.at - CALL_LOG_RETENTION_DAYS * DAY_MS);
          nextPrune = entry.at + PRUNE_INTERVAL_MS;
        }
      } catch (error) {
        console.error("llm call log: write failed", error);
      }
    },
    stats(hours, dailyCallLimit) {
      const time = now();
      const since = time - hours * 3_600_000;
      const rows = db
        .prepare(
          `SELECT * FROM llm_calls WHERE at >= ? ORDER BY at LIMIT ${STATS_ROW_LIMIT}`,
        )
        .all(since) as unknown as Row[];
      const recent = db
        .prepare(
          `SELECT * FROM llm_calls ORDER BY id DESC LIMIT ${RECENT_LIMIT}`,
        )
        .all() as unknown as Row[];
      return {
        hours,
        since: new Date(since).toISOString(),
        retentionDays: CALL_LOG_RETENTION_DAYS,
        quota: quota(db, time, dailyCallLimit),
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

function quota(db: DatabaseSync, time: number, limit: number) {
  const day = new Date(time).toISOString().slice(0, 10);
  let used = 0;
  try {
    const row = db
      .prepare("SELECT day, calls FROM llm_daily_usage WHERE id=1")
      .get() as { day: string; calls: number } | undefined;
    if (row?.day === day) used = row.calls;
  } catch {
    // 未启用每日额度时没有这张表
  }
  return { day, used, limit };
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
      firstOutputP50Ms: percentile(firstOutput, 0.5),
      firstOutputP90Ms: percentile(firstOutput, 0.9),
      durationP50Ms: percentile(durations, 0.5),
      durationP90Ms: percentile(durations, 0.9),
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
      : 1;
  return { operation, attempt };
}

// 包在每个模型外面，记录这一次实际发给服务商的调用。
// 流式调用以第一段正文或思考作为首字时间，在流结束、出错或被取消时落库。
export function callLogMiddleware(options: {
  log: CallLog;
  modelId: string;
  now?: () => number;
}): LanguageModelMiddleware {
  const now = options.now ?? Date.now;
  return {
    specificationVersion: "v4",
    async wrapGenerate({ doGenerate, params, model }) {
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
      }
    },
    async wrapStream({ doStream, params, model }) {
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
        options.log.record({
          ...value,
          inputTokens: usage.input,
          outputTokens: usage.output,
        });
      };

      let result: Awaited<ReturnType<typeof doStream>>;
      try {
        result = await doStream();
      } catch (error) {
        record(failure(error, params.abortSignal, entry));
        throw error;
      }
      const reader = result.stream.getReader();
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
