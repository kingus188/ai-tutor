import { tutoringChatRequestSchema } from "@ai-tutor/shared/schemas";
import { Hono } from "hono";
import { parseJsonBody } from "../../http/errors";
import { streamTutoringResponse } from "./chat-response";
import type { TutoringService } from "./tutoring.service";

export function tutoringRoutes(
  tutoring: TutoringService,
  options: { ndjsonFlushMs?: number } = {},
): Hono {
  return new Hono().post("/chat", async (c) => {
    const request = await parseJsonBody(c, tutoringChatRequestSchema);
    return streamTutoringResponse(c, tutoring, request, options);
  });
}
