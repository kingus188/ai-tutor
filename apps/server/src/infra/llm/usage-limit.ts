import type { LanguageModelMiddleware } from "ai";
import type { Database } from "../db/database";
import { AppError } from "../../http/errors";

export function llmUsageLimit(options: {
  db: Database;
  dailyCalls: number;
  maxOutputTokens: number;
  now?: () => number;
}): LanguageModelMiddleware {
  const { db, dailyCalls, maxOutputTokens } = options;
  const now = options.now ?? Date.now;
  // Atomic reservation: a new UTC day resets the counter, otherwise only below the limit.
  const reserve = (day: string) =>
    db.one(
      `INSERT INTO llm_daily_usage(id,day,calls) VALUES (1,$1,1)
    ON CONFLICT(id) DO UPDATE SET day=excluded.day,
      calls=CASE WHEN llm_daily_usage.day=excluded.day THEN llm_daily_usage.calls+1 ELSE 1 END
    WHERE llm_daily_usage.day<>excluded.day OR llm_daily_usage.calls<$2
    RETURNING calls`,
      [day, dailyCalls],
    );

  return {
    specificationVersion: "v4",
    async transformParams({ params }) {
      params.abortSignal?.throwIfAborted();
      // Reserve before dispatch: concurrent calls, retries and failed attempts all consume quota.
      if (!(await reserve(new Date(now()).toISOString().slice(0, 10)))) {
        throw new AppError(
          429,
          "LLM_DAILY_LIMIT",
          "今日 AI 用量已达上限，请明天再试",
        );
      }
      return {
        ...params,
        maxOutputTokens: Math.min(
          params.maxOutputTokens ?? maxOutputTokens,
          maxOutputTokens,
        ),
      };
    },
  };
}
