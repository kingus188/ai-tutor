import { tutoringChatRequestSchema } from "@ai-tutor/shared/schemas";
import type { Hono } from "hono";
import { AppError, parseJsonBody } from "../../http/errors";
import { authenticatedRouter, sessionUser } from "../auth/auth.routes";
import type { AuthService } from "../auth/auth.service";
import type {
  ConversationRepository,
  ConversationTurn,
} from "./conversation.repository";
import { streamTutoringResponse } from "./chat-response";
import type { TutoringService } from "./tutoring.service";

export interface TutoringRouteOptions {
  auth?: AuthService;
  conversations?: ConversationRepository;
  // NDJSON 合并窗口（毫秒），0 表示每个上游片段单独一行
  ndjsonFlushMs?: number;
}

export function tutoringRoutes(
  tutoring: TutoringService,
  { auth, conversations, ndjsonFlushMs }: TutoringRouteOptions = {},
): Hono {
  const router = authenticatedRouter(auth);
  const repository = () => {
    if (!conversations)
      throw new AppError(
        503,
        "CONVERSATIONS_UNAVAILABLE",
        "对话存储暂时不可用，请稍后再试",
      );
    return conversations;
  };
  router.get("/conversations", (c) =>
    c.json(repository().list(sessionUser(auth, c).id)),
  );
  router.get("/conversations/:id", (c) =>
    c.json(repository().detail(sessionUser(auth, c).id, c.req.param("id"))),
  );
  return router.post("/chat", async (c) => {
    const request = await parseJsonBody(c, tutoringChatRequestSchema);
    let turn: ConversationTurn;
    try {
      turn = repository().begin(sessionUser(auth, c).id, request);
    } catch (err) {
      if (err instanceof AppError) throw err;
      console.error("tutoring chat: storage unavailable", err);
      throw new AppError(
        500,
        "CONVERSATION_SAVE_FAILED",
        "对话保存失败，请稍后重试",
      );
    }
    c.header("X-Conversation-Id", turn.id);
    return streamTutoringResponse(
      c,
      tutoring,
      { ...request, messages: turn.messages },
      {
        storage: turn.storage,
        complete: (answer) => {
          sessionUser(auth, c);
          turn.complete(answer);
        },
        release: () => turn.release(),
        ndjsonFlushMs,
      },
    );
  });
}
