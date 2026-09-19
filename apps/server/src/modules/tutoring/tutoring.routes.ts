import { tutoringChatRequestSchema } from "@ai-tutor/shared/schemas";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import { parseJsonBody } from "../../http/errors";
import type { TutoringService } from "./tutoring.service";

const INTERRUPTED_NOTICE = "\n\n（连接中断了，请再发一次）";

export function tutoringRoutes(tutoring: TutoringService): Hono {
  return new Hono().post("/chat", async (c) => {
    const request = await parseJsonBody(c, tutoringChatRequestSchema);
    // 在开始流式响应之前拿到模型的连接，失败时还能返回正常的错误状态码
    const chunks = await tutoring.chat(request);

    c.header("Content-Type", "text/plain; charset=utf-8");
    return stream(c, async (out) => {
      try {
        for await (const text of chunks) await out.write(text);
      } catch (err) {
        console.error("tutoring chat: stream broken", err);
        await out.write(INTERRUPTED_NOTICE);
      }
    });
  });
}
