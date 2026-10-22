import type { ApiErrorBody } from "@ai-tutor/shared";
import type { Context, ErrorHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { z } from "zod";

// 业务错误：message 会原样展示给学生，不能包含内部细节
export class AppError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function errorBody(code: string, message: string): ApiErrorBody {
  return { error: { code, message } };
}

export async function parseJsonBody<T>(
  c: Context,
  schema: z.ZodType<T>,
): Promise<T> {
  const raw: unknown = await c.req.json().catch(() => null);
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new AppError(
      400,
      "INVALID_REQUEST",
      result.error.issues[0]?.message ?? "请求格式不正确",
    );
  }
  return result.data;
}

export const handleError: ErrorHandler = (err, c) => {
  if (err instanceof AppError)
    return c.json(errorBody(err.code, err.message), err.status);
  console.error("unhandled error", err);
  return c.json(errorBody("INTERNAL_ERROR", "服务器出错了，请稍后再试"), 500);
};
