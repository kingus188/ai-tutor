import { Hono } from "hono";
import { z } from "zod";
import { AppError } from "../../http/errors";
import type { CallLog } from "../../infra/llm/call-log";

// 只读的模型运行数据。挂在 adminRoutes 下，由它负责登录、管理员和 CSRF 校验。
export function llmAdminRoutes(options: {
  log: CallLog;
  dailyCallLimit: number;
}): Hono {
  return new Hono().get("/usage", (c) => {
    const parsed = z
      .object({ hours: z.coerce.number().int().min(1).max(720).default(24) })
      .safeParse(c.req.query());
    if (!parsed.success)
      throw new AppError(400, "INVALID_REQUEST", "统计时间范围不正确");
    return c.json(options.log.stats(parsed.data.hours, options.dailyCallLimit));
  });
}
