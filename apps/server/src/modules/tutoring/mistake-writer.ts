import { tool, type ToolSet } from "ai";
import type { ChatMessage } from "@ai-tutor/shared/schemas";
import { z } from "zod";
import { LEARNING_TOKEN_HEADER, learningBaseUrl } from "./learning-tools";

const receipt = z.object({
  status: z.enum(["submitted", "already_submitted"]),
  uploadId: z.uuid(),
  processingStatus: z.enum([
    "PENDING",
    "PROCESSING",
    "UNDER_REVIEW",
    "FAILED",
    "RETURNED",
  ]),
  note: z.string().max(500),
});

/** Image bytes come from this owner's user messages, never from model arguments or URLs. */
export function mistakeWriter(
  baseUrl: string,
  token: string,
  messages: ChatMessage[],
  fetcher: typeof fetch = fetch,
): ToolSet {
  const url = new URL("mistakes", learningBaseUrl(baseUrl));
  const images = messages
    .filter((message) => message.role === "user" && message.image)
    .map((message) => message.image!);
  const saves = new Map<string, Promise<z.infer<typeof receipt>>>();
  return {
    save_mistake: tool({
      description: `Submit one original user image to this student's mistake recognition and review workflow, only when the student explicitly asks to save it. There are ${images.length} user images in chronological order, indexed from 0; the latest image is ${images.length - 1}. Save the whole selected image; if it contains several questions and only one is requested, ask for a cropped question image first. With no image, ask for a question photo. Repeated saves reuse the same result. A submitted image is not yet a confirmed mistake. Report FAILED or RETURNED honestly. Never invent a mistake reference from an upload ID.`,
      inputSchema: z
        .object({ imageIndex: z.number().int().min(0).max(79) })
        .strict(),
      execute: async ({ imageIndex }, { abortSignal }) => {
        abortSignal?.throwIfAborted();
        const image = images[imageIndex];
        if (!image)
          throw new Error(
            "No original user image at this index. Ask the student for a question photo.",
          );
        const existing = saves.get(image);
        if (existing) return existing;
        if (saves.size >= 2)
          throw new Error(
            "At most two original images can be submitted per turn.",
          );
        const pending = (async () => {
          let response: Response | undefined;
          try {
            response = await fetcher(url, {
              method: "POST",
              headers: {
                [LEARNING_TOKEN_HEADER]: token,
                Accept: "application/json",
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ image }),
              redirect: "error",
              signal: AbortSignal.any([
                AbortSignal.timeout(15_000),
                ...(abortSignal ? [abortSignal] : []),
              ]),
            });
            if (
              !response.ok ||
              !/^application\/json(?:;|$)/i.test(
                response.headers.get("Content-Type") ?? "",
              )
            )
              throw new Error("Unavailable submission response");
            const reader = response.body?.getReader();
            if (!reader) throw new Error("Missing submission response");
            const parts: Uint8Array[] = [];
            let size = 0;
            try {
              for (;;) {
                const chunk = await reader.read();
                if (chunk.done) break;
                size += chunk.value.byteLength;
                if (size > 8192)
                  throw new Error("Submission response exceeds budget");
                parts.push(chunk.value);
              }
            } finally {
              await reader.cancel().catch(() => {});
              reader.releaseLock();
            }
            const result = receipt.parse(
              JSON.parse(
                new TextDecoder("utf-8", { fatal: true }).decode(
                  Buffer.concat(parts),
                ),
              ),
            );
            abortSignal?.throwIfAborted();
            return result;
          } catch {
            abortSignal?.throwIfAborted();
            throw new Error(
              "The mistake submission outcome could not be confirmed. Do not claim it was saved or automatically retry, including after resume. Ask the student to check pending uploads before explicitly requesting another attempt.",
            );
          } finally {
            await response?.body?.cancel().catch(() => {});
          }
        })();
        // Memoize failures as well: a lost receipt can still mean the write committed.
        saves.set(image, pending);
        return pending;
      },
    }),
  };
}
