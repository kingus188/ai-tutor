import { wrapLanguageModel } from "ai";
import { reasoningEfforts } from "@ai-tutor/shared";
import type { Database } from "../db/database";
import type { ModelProfile } from "../../config";
import { createChatModel } from "./ai-sdk";
import { callLogMiddleware, type CallLog } from "./call-log";
import { createModelRouter, type RoutedModels } from "./model-router";
import { createModelSettings } from "./model-settings";
import { llmOutputLimit } from "./output-limit";
import { gpt6Effort, isGpt6, supportedEfforts } from "./reasoning";

type ProviderModel = Parameters<typeof wrapLanguageModel>[0]["model"];

// Ten minutes for a full worksheet call unless the deployment config overrides it.
const DEFAULT_WORKSHEET_TIMEOUT_MS = 600_000;

// 每个模型由外到内：输出上限 → 调用记录 → 服务商。
// 业务模块拿到的是路由模型，按管理后台的设置选择和兜底。
export async function createModels(options: {
  profiles: ModelProfile[];
  db: Database;
  log: CallLog;
  maxOutputTokens: number;
  worksheetModelId?: string;
  worksheetTimeoutMs?: number;
  now?: () => number;
  // 测试用：替换真正的服务商模型
  provider?: (profile: ModelProfile) => ProviderModel;
}) {
  const { profiles, db, log, now } = options;
  const provider =
    options.provider ??
    ((profile: ModelProfile, responseTimeoutMs?: number) =>
      createChatModel({
        apiKey: profile.apiKey,
        responseTimeoutMs,
        baseURL: profile.baseURL,
        model: profile.model,
        ...(profile.requestOverrides
          ? { requestOverrides: profile.requestOverrides }
          : {}),
      }));
  const providerCalls = { active: 0 };
  const outputLimit = llmOutputLimit({
    maxOutputTokens: options.maxOutputTokens,
  });
  function instrument(profile: ModelProfile, responseTimeoutMs?: number) {
    return wrapLanguageModel({
      model: wrapLanguageModel({
        model: provider(profile, responseTimeoutMs),
        middleware: callLogMiddleware({
          log,
          modelId: profile.id,
          now,
          activity: providerCalls,
        }),
      }),
      middleware: outputLimit,
    });
  }
  const routed: RoutedModels = new Map(
    profiles.map((p) => [
      p.id,
      instrument(
        p,
        p.id === options.worksheetModelId
          ? DEFAULT_WORKSHEET_TIMEOUT_MS
          : undefined,
      ),
    ]),
  );
  const worksheetModels = new Map(
    profiles.map((p) => [
      p.id,
      instrument(p, options.worksheetTimeoutMs ?? DEFAULT_WORKSHEET_TIMEOUT_MS),
    ]),
  );
  const gpt6Ids = new Set(
    profiles.filter((p) => isGpt6(p.model)).map((p) => p.id),
  );
  const settings = await createModelSettings({
    db,
    worksheetModelId: options.worksheetModelId,
    ids: profiles.map((profile) => profile.id),
    efforts: new Map(profiles.map((p) => [p.id, supportedEfforts(p)])),
    storedEffort: (id, effort) =>
      gpt6Ids.has(id) ? gpt6Effort(effort) : effort,
    now,
  });
  const labels = new Map(
    profiles.map((profile) => [profile.id, profile.label]),
  );
  return {
    get activeProviderCalls() {
      return providerCalls.active;
    },
    model: createModelRouter({ models: routed, settings }),
    // 公开的可选模型列表：只有 id 和名称，按当前优先级排列
    worksheetCandidates: () =>
      settings
        .candidates("worksheet")
        .map((entry) => ({ ...entry, model: worksheetModels.get(entry.id)! })),
    catalog: () =>
      settings
        .candidates("chat")
        .map(({ id }) => ({ id, label: labels.get(id)! })),
    reasoningEfforts: () =>
      reasoningEfforts.filter(
        (level) =>
          settings.candidates("chat", { level, required: true }).length,
      ),
    admin: { profiles, routed, settings },
  };
}
