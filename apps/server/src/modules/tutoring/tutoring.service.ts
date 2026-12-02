import type { TutoringChatRequest } from "@ai-tutor/shared";
import type { LanguageModel, ToolSet } from "ai";
import type { Storage } from "@earendil-works/pi-durable";
import { AppError } from "../../http/errors";
import { rethrowModelAppError, type StreamPiece } from "../../infra/llm/ai-sdk";
import { durableChat } from "./durable-chat";
import type { TutorMemory } from "./memory.schema";

interface TutoringServiceDeps {
  model: LanguageModel;
}

export interface TutoringService {
  // 请求带 reasoning 时才会产出思考片段
  chat(
    request: TutoringChatRequest,
    signal?: AbortSignal,
    storage?: Storage,
    memories?: TutorMemory[],
    tools?: ToolSet,
    onRetry?: () => void,
  ): Promise<AsyncIterable<StreamPiece>>;
}

export function createTutoringService({
  model,
}: TutoringServiceDeps): TutoringService {
  return {
    async chat(request, signal, storage, memories, tools, onRetry) {
      try {
        return await durableChat(
          model,
          request,
          signal,
          storage,
          memories,
          tools,
          onRetry,
        );
      } catch (err) {
        if (signal?.aborted)
          throw new AppError(400, "REQUEST_CANCELLED", "已取消");
        if (
          storage ||
          !(err instanceof AppError && err.code === "UPSTREAM_BUSY")
        )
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
