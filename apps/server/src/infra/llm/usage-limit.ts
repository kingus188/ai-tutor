import type { LanguageModelMiddleware } from "ai";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "../../http/errors";

export function llmUsageLimit(options: {
  db: DatabaseSync;
  dailyCalls: number;
  maxOutputTokens: number;
  worksheetMaxOutputTokens?: number;
  now?: () => number;
}): LanguageModelMiddleware {
  const { db, dailyCalls, maxOutputTokens } = options;
  const now = options.now ?? Date.now;
  db.exec(`CREATE TABLE IF NOT EXISTS llm_daily_usage (
    id INTEGER PRIMARY KEY CHECK(id=1), day TEXT NOT NULL, calls INTEGER NOT NULL
  )`);
  const reserve =
    db.prepare(`INSERT INTO llm_daily_usage(id,day,calls) VALUES (1,?,1)
    ON CONFLICT(id) DO UPDATE SET day=excluded.day,
      calls=CASE WHEN day=excluded.day THEN calls+1 ELSE 1 END
    WHERE day<>excluded.day OR calls<?
    RETURNING calls`);

  return {
    specificationVersion: "v4",
    async transformParams({ params }) {
      params.abortSignal?.throwIfAborted();
      // Reserve before dispatch: concurrent calls, retries and failed attempts all consume quota.
      if (
        !reserve.get(new Date(now()).toISOString().slice(0, 10), dailyCalls)
      ) {
        throw new AppError(
          429,
          "LLM_DAILY_LIMIT",
          "今日 AI 用量已达上限，请明天再试",
        );
      }
      const limit =
        params.providerOptions?.aiTutor?.worksheet === true
          ? (options.worksheetMaxOutputTokens ?? maxOutputTokens)
          : maxOutputTokens;
      return {
        ...params,
        maxOutputTokens: Math.min(params.maxOutputTokens ?? limit, limit),
      };
    },
  };
}
