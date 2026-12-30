import {
  API_PREFIX,
  CHAT_REQUEST_MAX_BYTES,
  REQUEST_MAX_BYTES,
} from "@ai-tutor/shared";
import type { TutoringModelsResponse } from "@ai-tutor/shared";
import type { LanguageModel } from "ai";
import type { BlockList } from "node:net";
import { originalStreamMedia } from "./modules/problem/worksheet-originals";
import {
  practiceRoutes,
  practiceGuard,
} from "./modules/problem/repractice.routes";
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
import type { TutoringAdmission } from "./modules/tutoring/admission";
import type { CallLog } from "./infra/llm/call-log";
import {
  type LlmAdminModels,
  llmAdminRoutes,
} from "./modules/llm-admin/llm-admin.routes";

export interface AppDeps {
  model: LanguageModel;
  titleModel?: LanguageModel;
  imageAnalysis?: ImageAnalysisDeps;
  conversations?: ConversationRepository;
  /** Share one instance across listeners so both count against the same limits. */
  tutoringAdmission?: TutoringAdmission;
  /** Share one instance across listeners so per-owner learning stays serialized. */
  memory?: MemoryService;
  allowedClients?: BlockList;
  rateLimit?: { requestsPerMinute: number; trustProxy: boolean };
  streamEventFlushMs?: number;
  learningUrl?: string;
  questionsEnabled?: boolean;
  modelCatalog?: () => TutoringModelsResponse["models"];
  reasoningEfforts?: () => TutoringModelsResponse["reasoningEfforts"];
  llmAdmin?: {
    log: CallLog;
    models?: Omit<LlmAdminModels, "actor">;
  };
}

// Loopback or a source-restricted BFF listener; callers own authentication.
export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  if (process.env.NODE_ENV !== "test") app.use(logger());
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
  app.use(API_PREFIX + "/repractice/*", practiceGuard);
  const limitBody = bodyLimit({
    maxSize: REQUEST_MAX_BYTES,
    onError: (c) =>
      c.json(errorBody("PAYLOAD_TOO_LARGE", "请求体超过大小限制"), 413),
  });
  const limitChat = bodyLimit({
    maxSize: CHAT_REQUEST_MAX_BYTES,
    onError: (c) =>
      c.json(errorBody("PAYLOAD_TOO_LARGE", "本次上传超过大小限制"), 413),
  });
  app.use(`${API_PREFIX}/*`, (c, next) => {
    // The worksheet handler counts bytes as it reads its larger, authenticated upload.
    if (
      c.req.method === "POST" &&
      (c.req.path === API_PREFIX + "/problems/analyze-images" ||
        c.req.path.startsWith(API_PREFIX + "/repractice/"))
    )
      return next();
    if (c.req.method === "POST" && c.req.path === API_PREFIX + "/tutoring/chat")
      return limitChat(c, next);
    return limitBody(c, next);
  });
  app.use(`${API_PREFIX}/*`, async (c, next) => {
    if (
      (c.req.method === "POST" || c.req.method === "PUT") &&
      !(
        c.req.method === "POST" &&
        c.req.path === API_PREFIX + "/problems/analyze-images" &&
        originalStreamMedia.test(c.req.header("Content-Type") ?? "")
      ) &&
      !/^application\/json(?:\s*;|$)/i.test(c.req.header("Content-Type") ?? "")
    )
      throw new AppError(415, "JSON_REQUIRED", "请发送JSON请求");
    return next();
  });
  app.route(API_PREFIX + "/repractice", practiceRoutes(deps.model));
  app.get("/health", (c) => c.json({ ok: true }));
  app.get(`${API_PREFIX}/models`, (c) =>
    c.json({
      models: deps.modelCatalog?.() ?? [],
      reasoningEfforts: deps.reasoningEfforts?.() ?? [],
    } satisfies TutoringModelsResponse),
  );
  app.route(
    `${API_PREFIX}/problems`,
    problemRoutes(createProblemService(deps)),
  );
  app.route(
    `${API_PREFIX}/problems`,
    imageAnalysisRoutes(deps.imageAnalysis ?? {}),
  );
  app.route(
    `${API_PREFIX}/tutoring`,
    tutoringRoutes(createTutoringService({ model: deps.model }), {
      conversations: deps.conversations,
      titleModel: deps.titleModel,
      memory:
        deps.memory ??
        (deps.conversations
          ? new MemoryService(deps.model, deps.conversations.memories)
          : undefined),
      streamEventFlushMs: deps.streamEventFlushMs,
      learningUrl: deps.learningUrl,
      questionsEnabled: deps.questionsEnabled,
      admission: deps.tutoringAdmission,
    }),
  );
  if (deps.llmAdmin)
    app.route(
      `${API_PREFIX}/llm`,
      llmAdminRoutes({
        ...deps.llmAdmin,
        models: deps.llmAdmin.models && {
          ...deps.llmAdmin.models,
          actor: { id: "operator", name: "operator" },
        },
      }),
    );
  app.notFound((c) => c.json(errorBody("NOT_FOUND", "接口不存在"), 404));
  app.onError(handleError);
  return app;
}
