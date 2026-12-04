import type {
  LlmModelSettings,
  LlmModelSettingsAudit,
  SaveLlmModelSettings,
} from "@ai-tutor/shared";
import type { LanguageModelMiddleware } from "ai";
import type { Database } from "../db/database";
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
  ): Promise<LlmModelSettings>;
  audit(limit?: number): Promise<LlmModelSettingsAudit[]>;
}

interface Stored {
  order: string[];
  disabled: string[];
  fallbackAfterSeconds: number;
}

// 路由设置存在学习库里，管理员保存后立即生效，不需要重启。
// 模型本身（地址、模型名、Key）只来自环境变量，这里只保存 id。
export async function createModelSettings(options: {
  db: Database;
  ids: string[];
  now?: () => number;
}): Promise<ModelSettingsStore> {
  const { db, ids } = options;
  const now = options.now ?? Date.now;
  const row = await db.one<{
    value: string;
    updated_at: number;
    updated_by: string;
  }>("SELECT value, updated_at, updated_by FROM llm_model_settings WHERE id=1");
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
    async save(input, actor) {
      const next = validate(input, ids);
      const time = now();
      const after = JSON.stringify(next);
      await db.transaction(async (tx) => {
        // Read inside the (serialized) transaction: a concurrent save may have just
        // committed, and the audit entry must name what this save replaced.
        const stored = await tx.one<{ value: string }>(
          "SELECT value FROM llm_model_settings WHERE id=1",
        );
        const before = JSON.stringify(normalize(parse(stored?.value), ids));
        await tx.run(
          `INSERT INTO llm_model_settings(id,value,updated_at,updated_by) VALUES (1,$1,$2,$3)
           ON CONFLICT(id) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
          [after, time, actor.name],
        );
        await tx.run(
          "INSERT INTO llm_model_settings_audit(at,actor_id,actor_name,before,after) VALUES ($1,$2,$3,$4,$5)",
          [time, actor.id, actor.name, before, after],
        );
      });
      current = next;
      updatedAt = new Date(time).toISOString();
      updatedBy = actor.name;
      return view();
    },
    async audit(limit = 20) {
      return (
        await db.query<{
          at: number;
          actor_name: string;
          before: string;
          after: string;
        }>(
          "SELECT at, actor_name, before, after FROM llm_model_settings_audit ORDER BY id DESC LIMIT $1",
          [limit],
        )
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
  usedToday(modelId: string): Promise<number>;
}

export function createModelUsage(options: {
  db: Database;
  now?: () => number;
}): ModelUsage {
  const { db } = options;
  const now = options.now ?? Date.now;
  const reserve = (modelId: string, day: string, limit: number) =>
    db.one(
      `INSERT INTO llm_model_daily_usage(model_id,day,calls) VALUES ($1,$2,1)
    ON CONFLICT(model_id) DO UPDATE SET day=excluded.day,
      calls=CASE WHEN llm_model_daily_usage.day=excluded.day THEN llm_model_daily_usage.calls+1 ELSE 1 END
    WHERE llm_model_daily_usage.day<>excluded.day OR llm_model_daily_usage.calls<$3
    RETURNING calls`,
      [modelId, day, limit],
    );
  const today = () => new Date(now()).toISOString().slice(0, 10);
  return {
    middleware(modelId, dailyCalls) {
      return {
        specificationVersion: "v4",
        async transformParams({ params }) {
          params.abortSignal?.throwIfAborted();
          if (
            !(await reserve(
              modelId,
              today(),
              // int4 column: an unconfigured limit only counts.
              dailyCalls ?? 2_147_483_647,
            ))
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
    async usedToday(modelId) {
      const row = await db.one<{ day: string; calls: number }>(
        "SELECT day, calls FROM llm_model_daily_usage WHERE model_id=$1",
        [modelId],
      );
      return row?.day === today() ? row.calls : 0;
    },
  };
}
