import { wrapLanguageModel } from "ai";
import type { Database } from "../db/database";
import type { ModelProfile } from "../../config";
import { createChatModel } from "./ai-sdk";
import { callLogMiddleware, type CallLog } from "./call-log";
import { createModelRouter, type RoutedModels } from "./model-router";
import { createModelSettings } from "./model-settings";
import { llmOutputLimit } from "./output-limit";
import { supportedEfforts } from "./reasoning";
import { OpenAgentClient } from "./openagent-client";
import { createOpenAgentModel } from "./openagent-model";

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
  const clients: { profile: ModelProfile; client: OpenAgentClient }[] = [];
  const provider =
    options.provider ??
    ((profile: ModelProfile, responseTimeoutMs?: number) => {
      if (profile.openAgent) {
        let entry = clients.find(
          ({ profile: existing }) =>
            existing.baseURL === profile.baseURL &&
            existing.apiKey === profile.apiKey &&
            existing.openAgent?.username === profile.openAgent!.username &&
            existing.openAgent?.certificateSha256 ===
              profile.openAgent!.certificateSha256,
        );
        if (!entry) {
          entry = {
            profile,
            client: new OpenAgentClient({
              baseURL: profile.baseURL,
              username: profile.openAgent.username,
              password: profile.apiKey,
              certificateSha256: profile.openAgent.certificateSha256,
            }),
          };
          clients.push(entry);
        }
        return createOpenAgentModel({
          client: entry.client,
          model: profile.model,
          agentId: profile.openAgent.agentId,
          responseTimeoutMs,
        });
      }
      return createChatModel({
        apiKey: profile.apiKey,
        responseTimeoutMs,
        baseURL: profile.baseURL,
        model: profile.model,
        ...(profile.requestOverrides
          ? { requestOverrides: profile.requestOverrides }
          : {}),
      });
    });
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
        !p.openAgent && p.id === options.worksheetModelId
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
  const settings = await createModelSettings({
    db,
    worksheetModelId: options.worksheetModelId,
    ids: profiles.map((profile) => profile.id),
    efforts: new Map(profiles.map((p) => [p.id, supportedEfforts(p)])),
    now,
  });
  const labels = new Map(
    profiles.map((profile) => [profile.id, profile.label]),
  );
  return {
    get activeProviderCalls() {
      return providerCalls.active;
    },
    model: createModelRouter({
      models: routed,
      settings,
      ...(profiles.every((profile) => profile.openAgent) && {
        supportedUrls: routed.values().next().value!.supportedUrls,
      }),
    }),
    // 公开的可选模型列表：只有 id 和名称，按当前优先级排列
    worksheetCandidates: () =>
      settings
        .candidates("worksheet")
        .map((entry) => ({ ...entry, model: worksheetModels.get(entry.id)! })),
    catalog: () =>
      settings
        .candidates("chat")
        .map(({ id }) => ({ id, label: labels.get(id)! })),
    admin: { profiles, routed, settings },
  };
}
