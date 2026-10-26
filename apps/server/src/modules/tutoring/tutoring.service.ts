import type { ChatMessage, TutoringChatRequest } from "@ai-tutor/shared";
import { type LanguageModel, type ModelMessage, streamText } from "ai";
import { AppError } from "../../http/errors";
import { callLabel } from "../../infra/llm/call-log";
import {
  imagePart,
  rethrowModelAppError,
  startPieceStream,
  type StreamPiece,
} from "../../infra/llm/ai-sdk";
import { tutorPrompt } from "./tutor.prompt";

interface TutoringServiceDeps {
  model: LanguageModel;
}

export interface TutoringService {
  // 请求带 reasoning 时才会产出思考片段
  chat(
    request: TutoringChatRequest,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<StreamPiece>>;
}

const DEFAULT_IMAGE_TEXT = "请直接解答图片中的题目，并说明解题步骤。";

// 保留用户图片，后续追问仍能参考原题；客户端不能注入 system 消息。
export function toModelMessages(messages: ChatMessage[]): ModelMessage[] {
  return messages.map((m): ModelMessage => {
    if (m.role === "assistant" || !m.image)
      return { role: m.role, content: m.content };
    return {
      role: "user",
      content: [
        imagePart(m.image),
        { type: "text", text: m.content || DEFAULT_IMAGE_TEXT },
      ],
    };
  });
}

export function createTutoringService({
  model,
}: TutoringServiceDeps): TutoringService {
  return {
    async chat({ messages, reasoning = false, model: requested }, signal) {
      try {
        signal?.throwIfAborted();
        const result = streamText({
          model,
          abortSignal: signal,
          providerOptions: callLabel("chat", requested),
          system: tutorPrompt(),
          messages: toModelMessages(messages),
          // 错误由下面的 startPieceStream 和路由处理并记录，不再重复打印
          onError: () => {},
        });
        const completedStream = (async function* () {
          let completed = false;
          for await (const part of result.stream) {
            if (part.type === "finish")
              completed = part.finishReason === "stop";
            yield part;
          }
          if (!completed)
            throw new Error("Model stream ended without a successful finish");
        })();
        return await startPieceStream(completedStream, signal, { reasoning });
      } catch (err) {
        if (signal?.aborted)
          throw new AppError(400, "REQUEST_CANCELLED", "已取消");
        rethrowModelAppError(err);
        console.error("tutoring chat: llm call failed", err);
        throw new AppError(
          502,
          "LLM_UNAVAILABLE",
          "AI 服务暂时不可用，请稍后再试",
        );
      }
    },
  };
}
