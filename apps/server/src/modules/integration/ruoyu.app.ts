import { API_PREFIX } from "@ai-tutor/shared";
import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { logger } from "hono/logger";
import type { BlockList } from "node:net";
import type { AppDeps } from "../../app";
import { AppError, errorBody, handleError } from "../../http/errors";
import { llmRateLimit } from "../../http/llm-rate-limit";
import { createProblemService } from "../problem/problem.service";
import { createTutoringService } from "../tutoring/tutoring.service";
import { isAllowedClient } from "./allowed-clients";
import { serviceRoutes } from "./service.routes";

export type RuoyuDeps = Pick<
  AppDeps,
  "model" | "rateLimit" | "ndjsonFlushMs" | "modelCatalog"
> & {
  // Source allowlist for a listener bound beyond loopback; loopback peers are always allowed.
  allowedClients?: BlockList;
};

// This app intentionally has no auth, database, uploads or administration routes.
// Its only production mount is a separate, opt-in listener restricted to the BFF's
// source addresses (all interfaces by default), or bound to loopback only.
export function createRuoyuApp(deps: RuoyuDeps): Hono {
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

const REJECT_LOG_MS = 60_000;
const MAX_REJECT_LOG = 1_000;

function allowedClientsOnly(list: BlockList): MiddlewareHandler {
  // Log each rejected source at most once a minute so a LAN scanner cannot flood the logs.
  const logged = new Map<string, number>();
  return async (c, next) => {
    const peer =
      c.env?.incoming || c.env?.server?.incoming
        ? getConnInfo(c).remote.address
        : undefined;
    if (!peer || !isAllowedClient(list, peer)) {
      c.header("Cache-Control", "no-store");
      const source = peer ?? "unknown";
      const now = Date.now();
      if ((logged.get(source) ?? 0) <= now) {
        if (logged.size >= MAX_REJECT_LOG) logged.clear();
        logged.set(source, now + REJECT_LOG_MS);
        console.warn(
          `Ruoyu compatibility rejected client ${source}; add it to RUOYU_COMPAT_ALLOWED_IPS if it is the BFF`,
        );
      }
      throw new AppError(
        403,
        "CLIENT_REJECTED",
        "来源地址不在兼容接口白名单内",
      );
    }
    return next();
  };
}
