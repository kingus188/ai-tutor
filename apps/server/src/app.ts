import { API_PREFIX } from "@ai-tutor/shared";
import type { LanguageModel } from "ai";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { logger } from "hono/logger";
import { errorBody, handleError } from "./http/errors";
import type { Sealer } from "./infra/crypto/sealer";
import { problemRoutes } from "./modules/problem/problem.routes";
import { createProblemService } from "./modules/problem/problem.service";
import { tutoringRoutes } from "./modules/tutoring/tutoring.routes";
import { createTutoringService } from "./modules/tutoring/tutoring.service";

// 比 shared 里图片字段的上限略大，留出其他字段的空间
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface AppDeps {
  model: LanguageModel;
  sealer: Sealer;
}

// 在这里装配各个模块。新增模块时：创建 service，注入依赖，挂载路由
export function createApp(deps: AppDeps): Hono {
  const problems = createProblemService(deps);
  const tutoring = createTutoringService({ model: deps.model, problems });

  const app = new Hono();
  app.use(logger());
  app.use(
    `${API_PREFIX}/*`,
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json(errorBody("PAYLOAD_TOO_LARGE", "图片太大了，请重新拍一张"), 413),
    }),
  );

  app.get("/health", (c) => c.json({ ok: true }));
  app.route(`${API_PREFIX}/problems`, problemRoutes(problems));
  app.route(`${API_PREFIX}/tutoring`, tutoringRoutes(tutoring));

  app.notFound((c) => c.json(errorBody("NOT_FOUND", "接口不存在"), 404));
  app.onError(handleError);
  return app;
}
