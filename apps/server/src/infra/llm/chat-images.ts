import { tool, type ModelMessage } from "ai";
import { z } from "zod";
import { modelImage } from "./model-image";

export const chatPhotoBytes = 4 * 1024 * 1024;
export const chatPhotoPixels = 2560 * 1920;
const coordinate = z.number().int().min(0).max(1000);
export async function prepareChatImages(
  messages: ModelMessage[],
  signal: AbortSignal,
) {
  const photos = messages.flatMap((m) =>
    m.role === "user" && Array.isArray(m.content)
      ? m.content.filter((p) => p.type === "file")
      : [],
  );
  const limit = Math.min(
    chatPhotoPixels,
    Math.floor((9 * chatPhotoPixels) / Math.max(1, photos.length)),
  );
  const byteLimit = Math.min(
    chatPhotoBytes,
    Math.floor((9 * chatPhotoBytes) / Math.max(1, photos.length)),
  );
  const originals = new Map<number, { data: Buffer; mime: string }>();
  for (const [index, photo] of photos.entries()) {
    signal.throwIfAborted();
    if (typeof photo.data !== "string")
      throw new Error("Expected base64 tutoring image");
    const data = Buffer.from(photo.data, "base64");
    const prepared = await modelImage(
      data,
      photo.mediaType,
      limit,
      undefined,
      byteLimit,
    );
    if (prepared.reduced)
      originals.set(index + 1, { data, mime: photo.mediaType });
    photo.data = prepared.data;
    photo.mediaType = prepared.mime;
  }
  if (!originals.size) return;
  let reads = 0;
  return tool({
    description:
      "Inspect fine print or a diagram from the original uploaded photo. Photo numbers follow upload order starting at 1. Available originals: " +
      [...originals.keys()].join(", ") +
      ". Supply an upright crop [left,top,right,bottom] in the 0–1000 coordinate system. At most two detail reads per answer.",
    inputSchema: z
      .object({
        photo: z.number().int().positive(),
        box: z
          .tuple([coordinate, coordinate, coordinate, coordinate])
          .refine(([x, y, r, b]) => x < r && y < b),
      })
      .strict(),
    execute: async ({ photo, box }, { abortSignal }) => {
      signal.throwIfAborted();
      abortSignal?.throwIfAborted();
      const source = originals.get(photo);
      if (!source || reads >= 2) throw new Error("Photo detail unavailable");
      reads++;
      const result = await modelImage(
        source.data,
        source.mime,
        chatPhotoPixels,
        box,
        chatPhotoBytes,
      );
      return { data: result.data, mediaType: result.mime };
    },
    toModelOutput: ({ output }) => ({
      type: "content",
      value: [
        {
          type: "file",
          mediaType: output.mediaType,
          data: { type: "data", data: output.data },
        },
      ],
    }),
  });
}
