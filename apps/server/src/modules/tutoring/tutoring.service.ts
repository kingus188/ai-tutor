import type { ChatMessage, TutoringChatRequest } from "@ai-tutor/shared";
import { type LanguageModel, type ModelMessage, streamText } from "ai";
import { AppError } from "../../http/errors";
import { imagePart, startTextStream } from "../../infra/llm/ai-sdk";
import type { ProblemService } from "../problem/problem.service";
import { tutorPrompt } from "./tutor.prompt";

interface TutoringServiceDeps {
  model: LanguageModel;
  problems: ProblemService;
}

export interface TutoringService {
  chat(request: TutoringChatRequest, signal?: AbortSignal): Promise<AsyncIterable<string>>;
}

const DEFAULT_DRAFT_TEXT = "这是我的草稿，帮我看看哪里错了";

// 只把最后一条消息的图片发给模型，更早的图片换成文字说明，避免每轮重复付图片的 token 费用
export function toModelMessages(messages: ChatMessage[]): ModelMessage[] {
  const lastIndex = messages.length - 1;
  return messages.map((m, i): ModelMessage => {
    if (m.role === "assistant" || !m.image) return { role: m.role, content: m.content };
    if (i < lastIndex) return { role: "user", content: `（学生上传过一张草稿图片）${m.content}` };
    return {
      role: "user",
      content: [
        imagePart(m.image),
        { type: "text", text: m.content || DEFAULT_DRAFT_TEXT },
      ],
    };
  });
}

export function createTutoringService({ model, problems }: TutoringServiceDeps): TutoringService {
  return {
    async chat({ token, messages }, signal) {
      const solution = problems.openSolution(token);
      try {
        signal?.throwIfAborted();
        const result = streamText({
          model,
          abortSignal: signal,
          system: tutorPrompt(solution),
          messages: toModelMessages(messages),
          // 错误由下面的 startTextStream 和路由处理并记录，不再重复打印
          onError: () => {},
        });
        return await startTextStream(result.stream, signal);
      } catch (err) {
        if (signal?.aborted) throw new AppError(400, "REQUEST_CANCELLED", "已取消");
        console.error("tutoring chat: llm call failed", err);
        throw new AppError(502, "LLM_UNAVAILABLE", "AI 服务暂时不可用，请稍后再试");
      }
    },
  };
}
