import { API_PREFIX } from "@ai-tutor/shared";
import type { LanguageModel } from "ai";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { logger } from "hono/logger";
import { llmRateLimit } from "./http/llm-rate-limit";
import { AppError, errorBody, handleError } from "./http/errors";
import { problemRoutes } from "./modules/problem/problem.routes";
import { createProblemService } from "./modules/problem/problem.service";
import { tutoringRoutes } from "./modules/tutoring/tutoring.routes";
import { ConversationRepository } from "./modules/tutoring/conversation.repository";
import { createTutoringService } from "./modules/tutoring/tutoring.service";
import {
  adminRoutes,
  authRoutes,
  sessionUser,
} from "./modules/auth/auth.routes";
import type { CallLog } from "./infra/llm/call-log";
import {
  type LlmAdminModels,
  llmAdminRoutes,
} from "./modules/llm-admin/llm-admin.routes";
import type { AuthService } from "./modules/auth/auth.service";
import type { LearningContext } from "./modules/learning/learning.context";
import { createLearningRoutes } from "./modules/learning/learning.routes";
import { createUploadRoutes } from "./modules/learning/uploads.routes";
import { createMistakeRoutes } from "./modules/mistakes/mistakes.routes";
import { createHomeworkRoutes } from "./modules/homework/homework.routes";
import { createVocabularyRoutes } from "./modules/vocabulary/vocabulary.routes";
import { createTextbookAudioRoutes } from "./modules/vocabulary/textbook-audio.routes";

// 比 shared 里图片字段的上限略大，留出其他字段的空间
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface AppDeps {
  model: LanguageModel;
  auth?: AuthService;
  cookieSecure?: boolean;
  learning?: LearningContext;
  lexarborBaseUrl?: string;
  rateLimit?: { requestsPerMinute: number; trustProxy: boolean };
  // reasoning 模式 NDJSON 的片段合并窗口（毫秒），默认 50，0 表示不合并
  ndjsonFlushMs?: number;
  // 管理后台的模型运行数据；需要同时启用账号模块
  // 公开的可选模型列表（GET /api/v1/models），未提供时返回空列表
  modelCatalog?: () => { id: string; label: string }[];
  llmAdmin?: {
    log: CallLog;
    dailyCallLimit: number;
    models?: Omit<LlmAdminModels, "actor">;
  };
}

// 在这里装配各个模块。新增模块时：创建 service，注入依赖，挂载路由
export function createApp(deps: AppDeps): Hono {
  const problems = createProblemService(deps);
  const tutoring = createTutoringService({ model: deps.model });

  const app = new Hono();
  app.use(logger());
  app.use(`${API_PREFIX}/*`, llmRateLimit(deps.rateLimit));
  app.use(
    `${API_PREFIX}/*`,
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) =>
        c.json(errorBody("PAYLOAD_TOO_LARGE", "图片太大了，请重新拍一张"), 413),
    }),
  );

  app.get("/health", (c) => c.json({ ok: true }));
  app.get(`${API_PREFIX}/models`, (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ models: deps.modelCatalog?.() ?? [] });
  });
  if (deps.auth) {
    app.route(
      `${API_PREFIX}/auth`,
      authRoutes(deps.auth, { cookieSecure: deps.cookieSecure }),
    );
    app.route(
      `${API_PREFIX}/admin`,
      adminRoutes(deps.auth, {
        routes: deps.llmAdmin
          ? {
              "/llm": llmAdminRoutes({
                ...deps.llmAdmin,
                models: deps.llmAdmin.models && {
                  ...deps.llmAdmin.models,
                  actor: (c) => {
                    const user = sessionUser(deps.auth!, c);
                    return { id: user.id, name: user.displayName };
                  },
                },
              }),
            }
          : undefined,
        beforeDeleteUser: deps.learning
          ? (userId) => {
              const db = deps.learning!.db;
              if (
                db
                  .prepare(
                    "SELECT 1 FROM learning_student_accounts WHERE user_id=? LIMIT 1",
                  )
                  .get(userId) ||
                db
                  .prepare("SELECT 1 FROM learning_staff WHERE user_id=?")
                  .get(userId)
              )
                throw new AppError(
                  409,
                  "USER_IN_USE",
                  "账户仍关联学生或教职身份，请先解除关联",
                );
            }
          : undefined,
      }),
    );
  }
  if (deps.learning) {
    const ctx = deps.learning;
    app.route(`${API_PREFIX}/learning`, createLearningRoutes(ctx));
    app.route(`${API_PREFIX}/uploads`, createUploadRoutes(ctx));
    app.route(
      `${API_PREFIX}/mistakes`,
      createMistakeRoutes(ctx, { model: deps.model }),
    );
    app.route(`${API_PREFIX}/homework`, createHomeworkRoutes(ctx));
    app.route(
      `${API_PREFIX}/vocabulary`,
      createVocabularyRoutes(ctx, { lexarborBaseUrl: deps.lexarborBaseUrl }),
    );
    app.route(
      `${API_PREFIX}/textbook-audio`,
      createTextbookAudioRoutes(ctx, { lexarborBaseUrl: deps.lexarborBaseUrl }),
    );
  }
  app.route(`${API_PREFIX}/problems`, problemRoutes(problems, deps.auth));
  app.route(
    `${API_PREFIX}/tutoring`,
    tutoringRoutes(tutoring, {
      auth: deps.auth,
      conversations: deps.auth
        ? new ConversationRepository(deps.auth.database)
        : undefined,
      ndjsonFlushMs: deps.ndjsonFlushMs,
    }),
  );

  app.notFound((c) => c.json(errorBody("NOT_FOUND", "接口不存在"), 404));
  app.onError(handleError);
  return app;
}
