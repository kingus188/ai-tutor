import { tutoringChatRequestSchema } from "@ai-tutor/shared/schemas";
import { Hono, type Context } from "hono";
import { AppError, parseJsonBody } from "../../http/errors";
import { streamTutoringResponse } from "./chat-response";
import type { TutoringService } from "./tutoring.service";
import type {
  ConversationRepository,
  ConversationTurn,
} from "./conversation.repository";

function owner(c: Context, required = false): string | undefined {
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

export function tutoringRoutes(
  tutoring: TutoringService,
  options: {
    conversations?: ConversationRepository;
    ndjsonFlushMs?: number;
  } = {},
): Hono {
  const repository = () => {
    if (!options.conversations)
      throw new AppError(
        503,
        "CONVERSATIONS_UNAVAILABLE",
        "会话存储暂时不可用",
      );
    return options.conversations;
  };
  const router = new Hono();
  router.get("/conversations", (c) =>
    c.json(repository().list(owner(c, true)!)),
  );
  router.get("/conversations/:id", (c) =>
    c.json(repository().detail(owner(c, true)!, c.req.param("id"))),
  );
  return router.post("/chat", async (c) => {
    const request = await parseJsonBody(c, tutoringChatRequestSchema);
    const scope = owner(c, request.conversationId !== undefined);
    if (!scope) return streamTutoringResponse(c, tutoring, request, options);
    let turn: ConversationTurn;
    try {
      turn = repository().begin(scope, request);
    } catch (error) {
      if (error instanceof AppError) throw error;
      console.error("Agent conversation: storage unavailable", error);
      throw new AppError(
        500,
        "CONVERSATION_SAVE_FAILED",
        "会话保存失败，请稍后重试",
      );
    }
    c.header("X-Conversation-Id", turn.id);
    return streamTutoringResponse(
      c,
      tutoring,
      { ...request, messages: turn.messages },
      {
        ndjsonFlushMs: options.ndjsonFlushMs,
        storage: turn.storage,
        complete: (answer) => turn.complete(answer),
        release: () => turn.release(),
      },
    );
  });
}
