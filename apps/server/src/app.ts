import { API_PREFIX, REQUEST_MAX_BYTES } from "@ai-tutor/shared";
import type { LanguageModel } from "ai";
import type { BlockList } from "node:net";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { logger } from "hono/logger";
import { llmRateLimit } from "./http/llm-rate-limit";
import { AppError, errorBody, handleError } from "./http/errors";
import { allowedClientsOnly } from "./modules/integration/allowed-clients";
import { problemRoutes } from "./modules/problem/problem.routes";
import {
  imageAnalysisRoutes,
  type ImageAnalysisDeps,
} from "./modules/problem/image-analysis.routes";
import { createProblemService } from "./modules/problem/problem.service";
import { tutoringRoutes } from "./modules/tutoring/tutoring.routes";
import type { ConversationRepository } from "./modules/tutoring/conversation.repository";
import { createTutoringService } from "./modules/tutoring/tutoring.service";
import { MemoryService } from "./modules/tutoring/memory.service";
import type { QuestionAnalysisService } from "./modules/tutoring/question-analysis";
import type { CallLog } from "./infra/llm/call-log";
import {
  type LlmAdminModels,
  llmAdminRoutes,
} from "./modules/llm-admin/llm-admin.routes";

export interface AppDeps {
  model: LanguageModel;
  imageAnalysis?: Omit<ImageAnalysisDeps, "model">;
  conversations?: ConversationRepository;
  allowedClients?: BlockList;
  rateLimit?: { requestsPerMinute: number; trustProxy: boolean };
  ndjsonFlushMs?: number;
  learningUrl?: string;
  questionsEnabled?: boolean;
  collectionToken?: string;
  questionAnalysis?: QuestionAnalysisService;
  modelCatalog?: () => { id: string; label: string }[];
  llmAdmin?: {
    log: CallLog;
    dailyCallLimit: number;
    models?: Omit<LlmAdminModels, "actor">;
  };
}

// Loopback or a source-restricted BFF listener; callers own authentication.
export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  app.use(logger());
  if (deps.allowedClients)
    app.use("*", allowedClientsOnly(deps.allowedClients));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (
      c.req.header("Origin") !== undefined ||
      c.req.header("Sec-Fetch-Site") !== undefined
    )
      throw new AppError(403, "CSRF_REJECTED", "接口仅供受信任的后端调用");
    return next();
  });
  app.use(`${API_PREFIX}/*`, llmRateLimit(deps.rateLimit));
  app.use(
    `${API_PREFIX}/*`,
    bodyLimit({
      maxSize: REQUEST_MAX_BYTES,
      onError: (c) =>
        c.json(errorBody("PAYLOAD_TOO_LARGE", "图片太大了，请重新拍一张"), 413),
    }),
  );
  app.use(`${API_PREFIX}/*`, async (c, next) => {
    if (
      (c.req.method === "POST" || c.req.method === "PUT") &&
      !/^application\/json(?:\s*;|$)/i.test(c.req.header("Content-Type") ?? "")
    )
      throw new AppError(415, "JSON_REQUIRED", "请发送JSON请求");
    return next();
  });
  app.get("/health", (c) => c.json({ ok: true }));
  app.get(`${API_PREFIX}/models`, (c) =>
    c.json({ models: deps.modelCatalog?.() ?? [] }),
  );
  app.route(
    `${API_PREFIX}/problems`,
    problemRoutes(createProblemService(deps)),
  );
  app.route(
    `${API_PREFIX}/problems`,
    imageAnalysisRoutes({ model: deps.model, ...deps.imageAnalysis }),
  );
  app.route(
    `${API_PREFIX}/tutoring`,
    tutoringRoutes(createTutoringService({ model: deps.model }), {
      conversations: deps.conversations,
      memory: deps.conversations
        ? new MemoryService(deps.model, deps.conversations.memories)
        : undefined,
      ndjsonFlushMs: deps.ndjsonFlushMs,
      learningUrl: deps.learningUrl,
      questionsEnabled: deps.questionsEnabled,
      collectionToken: deps.collectionToken,
      questionAnalysis: deps.questionAnalysis,
    }),
  );
  if (deps.llmAdmin)
    app.route(
      `${API_PREFIX}/llm`,
      llmAdminRoutes({
        ...deps.llmAdmin,
        models: deps.llmAdmin.models && {
          ...deps.llmAdmin.models,
          actor: () => ({ id: "operator", name: "operator" }),
        },
      }),
    );
  app.notFound((c) => c.json(errorBody("NOT_FOUND", "接口不存在"), 404));
  app.onError(handleError);
  return app;
}
