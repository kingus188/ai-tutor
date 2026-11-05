import { createHash } from "node:crypto";
import type { TutoringChatRequest } from "@ai-tutor/shared";

export function turnIdentity(request: TutoringChatRequest): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        messages: request.messages,
        model: request.model ?? null,
        studentContext: request.studentContext,
      }),
    )
    .digest("hex");
}
