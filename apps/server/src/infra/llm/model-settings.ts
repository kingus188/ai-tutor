import type {
  LlmModelSettings,
  LlmModelSettingsAudit,
  SaveLlmModelSettings,
} from "@ai-tutor/shared";
import type { LanguageModelMiddleware } from "ai";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "../../http/errors";

export const DEFAULT_FALLBACK_AFTER_SECONDS = 60;
// 要给备用模型留出出字时间：调用方的首字等待常见为 110 秒（如 Ruoyu.study），
// Keep the first-output wait below the caller's 110-second default budget.
export const MAX_FALLBACK_AFTER_SECONDS = 90;

export interface ModelSettingsStore {
  get(): LlmModelSettings;
  // 按优先级排列的已启用模型；第一个是默认模型，其余依次兜底
  candidates(): string[];
  save(
    input: SaveLlmModelSettings,
    actor: { id: string; name: string },
  ): LlmModelSettings;
  audit(limit?: number): LlmModelSettingsAudit[];
}

interface Stored {
  order: string[];
  disabled: string[];
  fallbackAfterSeconds: number;
}

// 路由设置存在学习库里，管理员保存后立即生效，不需要重启。
// 模型本身（地址、模型名、Key）只来自环境变量，这里只保存 id。
export function createModelSettings(options: {
  db: DatabaseSync;
  ids: string[];
  now?: () => number;
}): ModelSettingsStore {
  const { db, ids } = options;
  const now = options.now ?? Date.now;
  db.exec(`CREATE TABLE IF NOT EXISTS llm_model_settings(
    id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL,
    updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS llm_model_settings_audit(
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor_id TEXT NOT NULL,
    actor_name TEXT NOT NULL, before TEXT NOT NULL, after TEXT NOT NULL
  );`);
  const row = db
    .prepare(
      "SELECT value, updated_at, updated_by FROM llm_model_settings WHERE id=1",
    )
    .get() as
    { value: string; updated_at: number; updated_by: string } | undefined;
  let current = normalize(parse(row?.value), ids);
  let updatedAt = row ? new Date(row.updated_at).toISOString() : null;
  let updatedBy = row?.updated_by ?? null;

  const view = (): LlmModelSettings => ({
    ...current,
    updatedAt,
    updatedBy,
  });

  return {
    get: view,
    candidates() {
      const enabled = current.order.filter(
        (id) => !current.disabled.includes(id),
      );
      // 环境变量改动后可能所有已启用的模型都不在了，宁可全部可用也不能停服
      return enabled.length ? enabled : current.order;
    },
    save(input, actor) {
      const next = validate(input, ids);
      const time = now();
      const before = JSON.stringify(current);
      const after = JSON.stringify(next);
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare(
          `INSERT INTO llm_model_settings(id,value,updated_at,updated_by) VALUES (1,?,?,?)
           ON CONFLICT(id) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
        ).run(after, time, actor.name);
        db.prepare(
          "INSERT INTO llm_model_settings_audit(at,actor_id,actor_name,before,after) VALUES (?,?,?,?,?)",
        ).run(time, actor.id, actor.name, before, after);
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
      current = next;
      updatedAt = new Date(time).toISOString();
      updatedBy = actor.name;
      return view();
    },
    audit(limit = 20) {
      return (
        db
          .prepare(
            "SELECT at, actor_name, before, after FROM llm_model_settings_audit ORDER BY id DESC LIMIT ?",
          )
          .all(limit) as {
          at: number;
          actor_name: string;
          before: string;
          after: string;
        }[]
      ).map((entry) => ({
        at: new Date(entry.at).toISOString(),
        actor: entry.actor_name,
        before: normalize(parse(entry.before), ids),
        after: normalize(parse(entry.after), ids),
      }));
    },
  };
}

function parse(value: string | undefined): Partial<Stored> {
  if (!value) return {};
  try {
    return JSON.parse(value) as Partial<Stored>;
  } catch {
    return {};
  }
}

// 已保存的设置里去掉环境变量中已删除的模型，新加的模型排在最后
function normalize(stored: Partial<Stored>, ids: string[]): Stored {
  const order = (Array.isArray(stored.order) ? stored.order : []).filter(
    (id, index, all) => ids.includes(id) && all.indexOf(id) === index,
  );
  for (const id of ids) if (!order.includes(id)) order.push(id);
  const disabled = (
    Array.isArray(stored.disabled) ? stored.disabled : []
  ).filter((id) => ids.includes(id));
  const seconds = stored.fallbackAfterSeconds;
  return {
    order,
    disabled,
    fallbackAfterSeconds:
      Number.isInteger(seconds) &&
      seconds! >= 0 &&
      seconds! <= MAX_FALLBACK_AFTER_SECONDS
        ? seconds!
        : DEFAULT_FALLBACK_AFTER_SECONDS,
  };
}

function validate(input: SaveLlmModelSettings, ids: string[]): Stored {
  const order = input.order;
  if (
    order.length !== ids.length ||
    new Set(order).size !== order.length ||
    order.some((id) => !ids.includes(id))
  )
    throw new AppError(
      400,
      "INVALID_REQUEST",
      "模型顺序必须包含全部模型且不能重复",
    );
  if (input.disabled.some((id) => !ids.includes(id)))
    throw new AppError(400, "INVALID_REQUEST", "停用的模型不存在");
  if (order.every((id) => input.disabled.includes(id)))
    throw new AppError(400, "INVALID_REQUEST", "至少要启用一个模型");
  return {
    order: [...order],
    disabled: order.filter((id) => input.disabled.includes(id)),
    fallbackAfterSeconds: input.fallbackAfterSeconds,
  };
}

// 每个模型的每日调用上限（可选）。和全局额度一样调用前原子预占、UTC 日切换，
// 没配上限时也计数，供管理页面显示今日用量。
export interface ModelUsage {
  middleware(modelId: string, dailyCalls?: number): LanguageModelMiddleware;
  usedToday(modelId: string): number;
}

export function createModelUsage(options: {
  db: DatabaseSync;
  now?: () => number;
}): ModelUsage {
  const { db } = options;
  const now = options.now ?? Date.now;
  db.exec(`CREATE TABLE IF NOT EXISTS llm_model_daily_usage(
    model_id TEXT PRIMARY KEY, day TEXT NOT NULL, calls INTEGER NOT NULL
  )`);
  const reserve =
    db.prepare(`INSERT INTO llm_model_daily_usage(model_id,day,calls) VALUES (?,?,1)
    ON CONFLICT(model_id) DO UPDATE SET day=excluded.day,
      calls=CASE WHEN day=excluded.day THEN calls+1 ELSE 1 END
    WHERE day<>excluded.day OR calls<?
    RETURNING calls`);
  const today = () => new Date(now()).toISOString().slice(0, 10);
  return {
    middleware(modelId, dailyCalls) {
      return {
        specificationVersion: "v4",
        async transformParams({ params }) {
          params.abortSignal?.throwIfAborted();
          if (
            !reserve.get(
              modelId,
              today(),
              dailyCalls ?? Number.MAX_SAFE_INTEGER,
            )
          )
            // 路由会换下一个模型；全部用完时再统一返回 LLM_DAILY_LIMIT
            throw new AppError(
              429,
              "LLM_MODEL_DAILY_LIMIT",
              "该模型今日用量已达上限",
            );
          return params;
        },
      };
    },
    usedToday(modelId) {
      const row = db
        .prepare(
          "SELECT day, calls FROM llm_model_daily_usage WHERE model_id=?",
        )
        .get(modelId) as { day: string; calls: number } | undefined;
      return row?.day === today() ? row.calls : 0;
    },
  };
}
