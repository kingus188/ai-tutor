import type { LlmModelsView, LlmModelTestResult } from "@ai-tutor/shared";
import { reasoningEfforts, taskOperations } from "@ai-tutor/shared";
import { supportedEfforts } from "../../infra/llm/reasoning";
import { streamText } from "ai";
import { Hono } from "hono";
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
} from "../../infra/llm/model-settings";

const TEST_PROMPT = "请只回答：1+1 等于几？";
const TEST_TIMEOUT_MS = 60_000;
// Model ids are short slugs; a settings list names at most this many models.
const MODEL_ID_MAX_CHARS = 32;
const MAX_MODELS = 20;
// The usage window the admin API reports on.
const DEFAULT_STATS_HOURS = 24;
const MAX_STATS_HOURS = 720;
// Only the beginning of a model test reply is returned.
const MAX_TEST_REPLY_CHARS = 200;

export interface LlmAdminModels {
  profiles: ModelProfile[];
  routed: RoutedModels;
  settings: ModelSettingsStore;
  actor: { id: string; name: string };
}

const featureRoute = z
  .array(z.string().max(MODEL_ID_MAX_CHARS))
  .min(1)
  .max(MAX_MODELS);
const saveSettings = z
  .object({
    taskRoutes: z
      .partialRecord(
        z.enum(taskOperations),
        z
          .array(
            z.strictObject({
              id: z.string().max(MODEL_ID_MAX_CHARS),
              reasoningEffort: z.enum(reasoningEfforts),
            }),
          )
          .min(1)
          .max(MAX_MODELS),
      )
      .optional(),
    routes: z
      .object({
        chat: featureRoute.optional(),
        worksheet: featureRoute.optional(),
      })
      .strict()
      .optional(),
    order: z.array(z.string().max(MODEL_ID_MAX_CHARS)).max(MAX_MODELS),
    disabled: z.array(z.string().max(MODEL_ID_MAX_CHARS)).max(MAX_MODELS),
    fallbackAfterSeconds: z
      .number()
      .int()
      .min(0)
      .max(MAX_FALLBACK_AFTER_SECONDS),
  })
  .strict();

// Mounted only on the private Agent API; model keys stay in environment variables.
export function llmAdminRoutes(options: {
  log: CallLog;
  models?: LlmAdminModels;
}): Hono {
  const router = new Hono().get("/usage", async (c) => {
    const parsed = z
      .object({
        hours: z.coerce
          .number()
          .int()
          .min(1)
          .max(MAX_STATS_HOURS)
          .default(DEFAULT_STATS_HOURS),
      })
      .safeParse(c.req.query());
    if (!parsed.success)
      throw new AppError(400, "INVALID_REQUEST", "统计时间范围不正确");
    return c.json(await options.log.stats(parsed.data.hours));
  });
  const models = options.models;
  if (!models) return router;

  const view = async (): Promise<LlmModelsView> => ({
    profiles: models.profiles.map((profile) => ({
      id: profile.id,
      label: profile.label,
      model: profile.model,
      baseURL: profile.baseURL,
      apiKeyEnv: profile.apiKeyEnv,
      supportedReasoningEfforts: supportedEfforts(profile),
    })),
    settings: models.settings.get(),
    audit: await models.settings.audit(),
    maxFallbackAfterSeconds: MAX_FALLBACK_AFTER_SECONDS,
  });

  router.get("/models", async (c) => c.json(await view()));
  router.put("/models/settings", async (c) => {
    await models.settings.save(
      await parseJsonBody(c, saveSettings),
      models.actor,
    );
    return c.json(await view());
  });
  // 只测这一个模型，不走兜底；会实际调用一次并写入调用记录（用途为后台测试）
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
      reply: reply.slice(0, MAX_TEST_REPLY_CHARS),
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
