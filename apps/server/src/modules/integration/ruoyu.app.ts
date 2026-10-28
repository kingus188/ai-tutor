import { API_PREFIX } from "@ai-tutor/shared";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { logger } from "hono/logger";
import type { AppDeps } from "../../app";
import { AppError, errorBody, handleError } from "../../http/errors";
import { llmRateLimit } from "../../http/llm-rate-limit";
import { createProblemService } from "../problem/problem.service";
import { createTutoringService } from "../tutoring/tutoring.service";
import { serviceRoutes } from "./service.routes";

export type RuoyuDeps = Pick<
  AppDeps,
  "model" | "rateLimit" | "ndjsonFlushMs" | "modelCatalog"
>;

// This app intentionally has no auth, database, uploads or administration routes.
// Its only production mount is a separate, opt-in listener bound to 127.0.0.1.
export function createRuoyuApp(deps: RuoyuDeps): Hono {
  const app = new Hono();
  app.use(logger());
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (
      c.req.header("Origin") !== undefined ||
      c.req.header("Sec-Fetch-Site") !== undefined
    )
      throw new AppError(403, "CSRF_REJECTED", "兼容接口仅供后端调用");
    return next();
  });
  app.use(`${API_PREFIX}/*`, llmRateLimit(deps.rateLimit));
  app.use(
    `${API_PREFIX}/*`,
    bodyLimit({
      maxSize: 8 * 1024 * 1024,
      onError: (c) =>
        c.json(errorBody("PAYLOAD_TOO_LARGE", "图片太大了，请重新拍一张"), 413),
    }),
  );
  app.get("/health", (c) => c.json({ ok: true }));
  app.route(
    API_PREFIX,
    serviceRoutes({
      problems: createProblemService(deps),
      tutoring: createTutoringService({ model: deps.model }),
      ndjsonFlushMs: deps.ndjsonFlushMs,
    }),
  );
  app.get(`${API_PREFIX}/models`, (c) =>
    c.json({ models: deps.modelCatalog?.() ?? [] }),
  );
  app.notFound((c) => c.json(errorBody("NOT_FOUND", "接口不存在"), 404));
  app.onError(handleError);
  return app;
}
