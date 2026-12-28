import type {
  AnswerMode,
  FeatureRoutes,
  LlmModelSettings,
  LlmModelSettingsAudit,
  SaveLlmModelSettings,
  TaskRoutes,
  TaskOperation,
  ReasoningEffort,
} from "@ai-tutor/shared";
import { taskOperations } from "@ai-tutor/shared";
import type { Database } from "../db/database";
import { AppError } from "../../http/errors";

export const DEFAULT_FALLBACK_AFTER_SECONDS = 60;
// Audit entries returned when the caller asks for none in particular.
const DEFAULT_AUDIT_LIMIT = 20;
// 要给备用模型留出出字时间：调用方的首字等待常见为 110 秒（如 Ruoyu.study），
// Keep the first-output wait below the caller's 110-second default budget.
export const MAX_FALLBACK_AFTER_SECONDS = 90;

export interface ModelCandidate {
  id: string;
  reasoningEffort?: ReasoningEffort;
}

// 无状态答疑的每一轮都有回答模式：standard 是普通回答
export type TurnMode = AnswerMode | "standard";

export interface ModelSettingsStore {
  get(): LlmModelSettings;
  // 按优先级排列的已启用模型；第一个是默认模型，其余依次兜底
  // mode 只用于答疑：思考深度由模式决定，优先于任务路由里的档位
  candidates(feature?: TaskOperation, mode?: TurnMode): ModelCandidate[];
  save(
    input: SaveLlmModelSettings,
    actor: { id: string; name: string },
  ): Promise<LlmModelSettings>;
  audit(limit?: number): Promise<LlmModelSettingsAudit[]>;
}

type Stored = SaveLlmModelSettings;

// 路由设置存在学习库里，管理员保存后立即生效，不需要重启。
// 模型本身（地址、模型名、Key）只来自环境变量，这里只保存 id。
export async function createModelSettings(options: {
  db: Database;
  ids: string[];
  efforts?: Map<string, ReasoningEffort[]>;
  // Read old task routes through the current provider's effort mapping.
  storedEffort?: (id: string, effort: ReasoningEffort) => ReasoningEffort;
  worksheetModelId?: string;
  now?: () => number;
}): Promise<ModelSettingsStore> {
  const { db, ids } = options;
  const now = options.now ?? Date.now;
  const row = await db.one<{
    value: string;
    updated_at: number;
    updated_by: string;
  }>("SELECT value, updated_at, updated_by FROM llm_model_settings WHERE id=1");
  let current = normalize(parse(row?.value), ids, options.storedEffort);
  let updatedAt = row ? new Date(row.updated_at).toISOString() : null;
  let updatedBy = row?.updated_by ?? null;

  const view = (): LlmModelSettings => ({
    ...current,
    updatedAt,
    updatedBy,
  });

  const supports = (id: string, effort: ReasoningEffort) =>
    options.efforts?.get(id)?.includes(effort) ?? false;

  const store: ModelSettingsStore = {
    get: view,
    candidates(feature, mode) {
      if (mode) {
        const routed = store.candidates(feature);
        // 普通回答优先用 low。没有声明支持 low 的端点保持原有设置，不能因此停服
        if (mode === "standard")
          return routed.map((entry) =>
            supports(entry.id, "low")
              ? { ...entry, reasoningEffort: "low" }
              : entry,
          );
        // 深度思考和复核必须用 high：跳过不支持的模型，绝不悄悄降级
        return routed
          .filter(({ id }) => supports(id, "high"))
          .map((entry) => ({ ...entry, reasoningEffort: "high" }));
      }
      const enabled = current.order.filter(
        (id) => !current.disabled.includes(id),
      );
      // 环境变量改动后可能所有已启用的模型都不在了，宁可全部可用也不能停服
      const available = enabled.length ? enabled : current.order;
      const task = feature && current.taskRoutes?.[feature];
      if (task)
        return task.filter(
          ({ id, reasoningEffort }) =>
            enabled.includes(id) && supports(id, reasoningEffort),
        );
      const override =
        (feature === "chat" || feature === "worksheet") &&
        current.routes?.[feature];
      if (override)
        return override
          .filter((id) => enabled.includes(id))
          .map((id) => ({ id }));
      if (feature === "worksheet") {
        const id = options.worksheetModelId;
        return id && available.includes(id) ? [{ id }] : [];
      }
      return available.map((id) => ({ id }));
    },
    async save(input, actor) {
      const time = now();
      const next = await db.transaction(async (tx) => {
        // Read inside the (serialized) transaction: a concurrent save may have just
        // committed, and the audit entry must name what this save replaced.
        const stored = await tx.one<{ value: string }>(
          "SELECT value FROM llm_model_settings WHERE id=1",
        );
        const prior = normalize(parse(stored?.value), ids);
        const next = validate(input, ids, options.efforts);
        // Older clients update only the global settings.
        if (input.routes === undefined && prior.routes)
          next.routes = prior.routes;
        if (input.taskRoutes === undefined && prior.taskRoutes)
          next.taskRoutes = prior.taskRoutes;
        const before = JSON.stringify(prior);
        const after = JSON.stringify(next);
        await tx.run(
          `INSERT INTO llm_model_settings(id,value,updated_at,updated_by) VALUES (1,$1,$2,$3)
           ON CONFLICT(id) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
          [after, time, actor.name],
        );
        await tx.run(
          "INSERT INTO llm_model_settings_audit(at,actor_id,actor_name,before,after) VALUES ($1,$2,$3,$4,$5)",
          [time, actor.id, actor.name, before, after],
        );
        return next;
      });
      current = normalize(next, ids, options.storedEffort);
      updatedAt = new Date(time).toISOString();
      updatedBy = actor.name;
      return view();
    },
    async audit(limit = DEFAULT_AUDIT_LIMIT) {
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
  return store;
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
function normalize(
  stored: Partial<Stored>,
  ids: string[],
  storedEffort?: (id: string, effort: ReasoningEffort) => ReasoningEffort,
): Stored {
  const order = (Array.isArray(stored.order) ? stored.order : []).filter(
    (id, index, all) => ids.includes(id) && all.indexOf(id) === index,
  );
  for (const id of ids) if (!order.includes(id)) order.push(id);
  const disabled = (
    Array.isArray(stored.disabled) ? stored.disabled : []
  ).filter((id) => ids.includes(id));
  const routes: FeatureRoutes = {};
  for (const feature of ["chat", "worksheet"] as const) {
    const route = stored.routes?.[feature];
    if (Array.isArray(route)) routes[feature] = idsInOrder(route, ids);
  }
  const seconds = stored.fallbackAfterSeconds;
  const taskRoutes: TaskRoutes = {};
  for (const feature of taskOperations) {
    const route = stored.taskRoutes?.[feature];
    if (Array.isArray(route))
      taskRoutes[feature] = route
        .filter((entry) => entry && ids.includes(entry.id))
        .map(({ id, reasoningEffort }) => ({
          id,
          reasoningEffort:
            storedEffort?.(id, reasoningEffort) ?? reasoningEffort,
        }));
  }
  return {
    order,
    disabled,
    ...(Object.keys(routes).length ? { routes } : {}),
    ...(Object.keys(taskRoutes).length ? { taskRoutes } : {}),
    fallbackAfterSeconds:
      Number.isInteger(seconds) &&
      seconds! >= 0 &&
      seconds! <= MAX_FALLBACK_AFTER_SECONDS
        ? seconds!
        : DEFAULT_FALLBACK_AFTER_SECONDS,
  };
}

function idsInOrder(route: string[], ids: string[]) {
  return [...new Set(route)].filter((id) => ids.includes(id));
}

function validate(
  input: SaveLlmModelSettings,
  ids: string[],
  efforts?: Map<string, ReasoningEffort[]>,
): Stored {
  const order = input.order;
  for (const [task, route] of Object.entries(input.taskRoutes ?? {})) {
    if (
      !route.length ||
      idsInOrder(
        route.map((entry) => entry.id),
        ids,
      ).length !== route.length
    )
      throw new AppError(
        400,
        "INVALID_REQUEST",
        `${task} 的模型列表须非空，且每个模型必须已登记并只出现一次`,
      );
    for (const { id, reasoningEffort } of route) {
      if (!efforts?.get(id)?.includes(reasoningEffort))
        throw new AppError(
          400,
          "INVALID_REQUEST",
          `${task} 的模型 ${id} 不支持思考深度 ${reasoningEffort}`,
        );
    }
  }
  for (const route of Object.values(input.routes ?? {})) {
    if (!route.length || idsInOrder(route, ids).length !== route.length)
      throw new AppError(
        400,
        "INVALID_REQUEST",
        "功能路由必须包含已配置的模型且不能重复",
      );
  }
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
    ...(input.routes ? { routes: input.routes } : {}),
    ...(input.taskRoutes && Object.keys(input.taskRoutes).length
      ? { taskRoutes: input.taskRoutes }
      : {}),
    order: [...order],
    disabled: order.filter((id) => input.disabled.includes(id)),
    fallbackAfterSeconds: input.fallbackAfterSeconds,
  };
}
