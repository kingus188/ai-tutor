import { MESSAGE_MAX_CHARS } from "@ai-tutor/shared";
import type { FollowUpContext } from "./lesson-markdown";

export function followUpPrefix(context?: FollowUpContext | null): string {
  return context ? `关于「${context.label}」：\n对应解答：\n${context.excerpt}\n\n我的问题：` : "";
}

export function composeFollowUp(input: string, context?: FollowUpContext | null): string {
  return followUpPrefix(context) + (input.trim() || (context ? "请再解释一下这一步，说明为什么这样做。" : ""));
}

export function availableQuestionLength(context?: FollowUpContext | null): number {
  return MESSAGE_MAX_CHARS - followUpPrefix(context).length;
}
