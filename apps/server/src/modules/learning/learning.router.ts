import { Hono } from "hono";
import { AppError } from "../../http/errors";
import type { LearningContext } from "./learning.context";

export function learningRouter(ctx: LearningContext): Hono {
  const router = new Hono();
  router.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    ctx.actor(c);
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
      if (
        c.req.header("X-Requested-With") !== "ai-tutor" ||
        c.req.header("Sec-Fetch-Site") === "cross-site"
      )
        throw new AppError(403, "CSRF_REJECTED", "请求未通过安全验证");
      if (
        !/^application\/json(?:\s*;|$)/i.test(
          c.req.header("Content-Type") ?? "",
        )
      )
        throw new AppError(415, "JSON_REQUIRED", "请发送JSON请求");
    }
    await next();
  });
  return router;
}
