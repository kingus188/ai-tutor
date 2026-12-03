import { wrapLanguageModel } from "ai";
import type { DatabaseSync } from "node:sqlite";
import type { ModelProfile } from "../../config";
import { createChatModel } from "./ai-sdk";
import { callLogMiddleware, type CallLog } from "./call-log";
import { createModelRouter, type RoutedModels } from "./model-router";
import { createModelSettings, createModelUsage } from "./model-settings";
import { llmUsageLimit } from "./usage-limit";

type ProviderModel = Parameters<typeof wrapLanguageModel>[0]["model"];

// 每个模型由外到内：单模型额度 → 全局额度和输出上限 → 调用记录 → 服务商。
// 业务模块拿到的是路由模型，按管理后台的设置选择和兜底。
export function createModels(options: {
  profiles: ModelProfile[];
  db: DatabaseSync;
  log: CallLog;
  dailyCalls: number;
  maxOutputTokens: number;
  worksheetModelId?: string;
  worksheetMaxOutputTokens?: number;
  now?: () => number;
  // 测试用：替换真正的服务商模型
  provider?: (profile: ModelProfile) => ProviderModel;
}) {
  const { profiles, db, log, now } = options;
  const provider =
    options.provider ??
    ((profile: ModelProfile) =>
      createChatModel({
        apiKey: profile.apiKey,
        responseTimeoutMs:
          profile.id === options.worksheetModelId ? 600_000 : undefined,
        baseURL: profile.baseURL,
        model: profile.model,
        ...(profile.requestOverrides
          ? { requestOverrides: profile.requestOverrides }
          : {}),
      }));
  const usage = createModelUsage({ db, now });
  const dailyLimit = llmUsageLimit({
    db,
    dailyCalls: options.dailyCalls,
    maxOutputTokens: options.maxOutputTokens,
    worksheetMaxOutputTokens: options.worksheetMaxOutputTokens,
    now,
  });
  const routed: RoutedModels = new Map(
    profiles.map((profile) => [
      profile.id,
      wrapLanguageModel({
        model: wrapLanguageModel({
          model: wrapLanguageModel({
            model: provider(profile),
            middleware: callLogMiddleware({ log, modelId: profile.id, now }),
          }),
          middleware: dailyLimit,
        }),
        middleware: usage.middleware(profile.id, profile.dailyCalls),
      }),
    ]),
  );
  const settings = createModelSettings({
    db,
    ids: profiles.map((profile) => profile.id),
    now,
  });
  const labels = new Map(
    profiles.map((profile) => [profile.id, profile.label]),
  );
  return {
    model: createModelRouter({ models: routed, settings }),
    // 公开的可选模型列表：只有 id 和名称，按当前优先级排列
    catalog: () =>
      settings.candidates().map((id) => ({ id, label: labels.get(id)! })),
    admin: { profiles, routed, settings, usage },
  };
}
