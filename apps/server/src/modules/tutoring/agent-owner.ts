import type { Context } from "hono";
import { AppError } from "../../http/errors";

export function agentOwner(c: Context, required: true): string;
export function agentOwner(c: Context, required?: boolean): string | undefined;
export function agentOwner(c: Context, required = false): string | undefined {
  const raw = c.req.header("X-Agent-Owner");
  if (raw === undefined && !required) return;
  const value = raw?.trim();
  if (!value || value.length > 128 || /[\x00-\x1f\x7f]/.test(value))
    throw new AppError(
      400,
      "CONVERSATION_OWNER_REQUIRED",
      "会话保存需要有效的归属标识",
    );
  return value;
}
