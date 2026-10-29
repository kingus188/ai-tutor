import {
  recognizeProblemRequestSchema,
  solveProblemRequestSchema,
  tutoringChatRequestSchema,
} from "@ai-tutor/shared/schemas";
import { Hono } from "hono";
import { AppError, parseJsonBody } from "../../http/errors";
import type { ProblemService } from "../problem/problem.service";
import { streamTutoringResponse } from "../tutoring/chat-response";
import type { TutoringService } from "../tutoring/tutoring.service";

// Mounted only on the dedicated compatibility listener, never on the public app.
export function serviceRoutes(options: {
  problems: ProblemService;
  tutoring: TutoringService;
  ndjsonFlushMs?: number;
}): Hono {
  const router = new Hono();
  router.use("*", async (c, next) => {
    if (
      c.req.method === "POST" &&
      !/^application\/json(?:\s*;|$)/i.test(c.req.header("Content-Type") ?? "")
    )
      throw new AppError(415, "JSON_REQUIRED", "请发送JSON请求");
    return next();
  });
  router.post("/problems/recognize", async (c) => {
    const { image, text, model } = await parseJsonBody(
      c,
      recognizeProblemRequestSchema,
    );
    return c.json(
      await options.problems.recognize(
        image ? { image, model } : { text: text!, model },
        c.req.raw.signal,
      ),
    );
  });
  router.post("/problems/solve", async (c) => {
    const request = await parseJsonBody(c, solveProblemRequestSchema);
    return c.json(await options.problems.solve(request, c.req.raw.signal));
  });
  router.post("/tutoring/chat", async (c) => {
    const request = await parseJsonBody(c, tutoringChatRequestSchema);
    if (request.conversationId !== undefined)
      throw new AppError(
        400,
        "INVALID_REQUEST",
        "兼容调用请携带消息历史，不支持对话 ID",
      );
    return streamTutoringResponse(c, options.tutoring, request, {
      ndjsonFlushMs: options.ndjsonFlushMs,
    });
  });
  return router;
}
