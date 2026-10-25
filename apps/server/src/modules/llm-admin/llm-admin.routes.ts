import type { LlmModelsView, LlmModelTestResult } from "@ai-tutor/shared";
import { streamText } from "ai";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { ModelProfile } from "../../config";
import { AppError, parseJsonBody } from "../../http/errors";
import {
  callLabel,
  errorCategory,
  type CallLog,
} from "../../infra/llm/call-log";
import type { RoutedModels } from "../../infra/llm/model-router";
import {
  MAX_FALLBACK_AFTER_SECONDS,
  type ModelSettingsStore,
  type ModelUsage,
} from "../../infra/llm/model-settings";

const TEST_PROMPT = "请只回答：1+1 等于几？";
const TEST_TIMEOUT_MS = 60_000;

export interface LlmAdminModels {
  profiles: ModelProfile[];
  routed: RoutedModels;
  settings: ModelSettingsStore;
  usage: ModelUsage;
  actor: (c: Context) => { id: string; name: string };
}

const saveSettings = z
  .object({
    order: z.array(z.string().max(32)).max(20),
    disabled: z.array(z.string().max(32)).max(20),
    fallbackAfterSeconds: z
      .number()
      .int()
      .min(0)
      .max(MAX_FALLBACK_AFTER_SECONDS),
  })
  .strict();

// 挂在 adminRoutes 下，由它负责登录、管理员和 CSRF 校验。
// 运行数据只读；模型配置只改启用、优先级和超时，模型本身和 Key 仍来自环境变量。
export function llmAdminRoutes(options: {
  log: CallLog;
  dailyCallLimit: number;
  models?: LlmAdminModels;
}): Hono {
  const router = new Hono().get("/usage", (c) => {
    const parsed = z
      .object({ hours: z.coerce.number().int().min(1).max(720).default(24) })
      .safeParse(c.req.query());
    if (!parsed.success)
      throw new AppError(400, "INVALID_REQUEST", "统计时间范围不正确");
    return c.json(options.log.stats(parsed.data.hours, options.dailyCallLimit));
  });
  const models = options.models;
  if (!models) return router;

  const view = (): LlmModelsView => ({
    profiles: models.profiles.map((profile) => ({
      id: profile.id,
      label: profile.label,
      model: profile.model,
      baseURL: profile.baseURL,
      apiKeyEnv: profile.apiKeyEnv,
      dailyCalls: profile.dailyCalls ?? null,
      usedToday: models.usage.usedToday(profile.id),
    })),
    settings: models.settings.get(),
    audit: models.settings.audit(),
    maxFallbackAfterSeconds: MAX_FALLBACK_AFTER_SECONDS,
  });

  router.get("/models", (c) => c.json(view()));
  router.put("/models/settings", async (c) => {
    models.settings.save(await parseJsonBody(c, saveSettings), models.actor(c));
    return c.json(view());
  });
  // 只测这一个模型，不走兜底；会占用每日额度并写入调用记录（用途为后台测试）
  router.post("/models/:id/test", async (c) => {
    await parseJsonBody(c, z.object({}).strict());
    const model = models.routed.get(c.req.param("id"));
    if (!model) throw new AppError(404, "MODEL_NOT_FOUND", "模型不存在");
    const signal = AbortSignal.any([
      c.req.raw.signal,
      AbortSignal.timeout(TEST_TIMEOUT_MS),
    ]);
    const started = Date.now();
    let firstOutputMs: number | null = null;
    let reply = "";
    const result = (ok: boolean, error = ""): LlmModelTestResult => ({
      ok,
      error,
      firstOutputMs,
      durationMs: Date.now() - started,
      reply: reply.slice(0, 200),
    });
    try {
      const stream = streamText({
        model,
        prompt: TEST_PROMPT,
        maxRetries: 0,
        abortSignal: signal,
        providerOptions: callLabel("admin-test"),
        onError: () => {},
      });
      for await (const part of stream.fullStream) {
        if (
          firstOutputMs === null &&
          (part.type === "text-delta" || part.type === "reasoning-delta")
        )
          firstOutputMs = Date.now() - started;
        if (part.type === "text-delta") reply += part.text;
        if (part.type === "error") throw part.error;
      }
      return c.json(reply.trim() ? result(true) : result(false, "empty"));
    } catch (error) {
      return c.json(
        result(false, errorCategory(signal.aborted ? signal.reason : error)),
      );
    }
  });
  return router;
}
