import { tool, type FilePart, type ModelMessage } from "ai";
import { z } from "zod";
import { CROP_COORDINATE_SCALE, modelImage } from "./model-image";

export const chatPhotoBytes = 4 * 1024 * 1024;
export const chatPhotoPixels = 2560 * 1920;
const coordinate = z.number().int().min(0).max(CROP_COORDINATE_SCALE);

// Chat Completions serializes tool responses as text. Send the actual crops
// in a user image message after acknowledging every call in the tool message.
export function attachPhotoDetails(messages: ModelMessage[]) {
  const last = messages.at(-1);
  if (last?.role !== "tool") return;
  const crops: FilePart[] = [];
  const content = last.content.map((part) => {
    if (
      part.type !== "tool-result" ||
      part.toolName !== "inspect_chat_photo" ||
      part.output.type !== "content"
    )
      return part;
    const [file] = part.output.value;
    if (file?.type !== "file" || file.data.type !== "data") return part;
    crops.push({
      type: "file",
      mediaType: file.mediaType,
      data: file.data.data,
    });
    return {
      ...part,
      output: {
        type: "text" as const,
        value: `See attached crop ${crops.length}.`,
      },
    };
  });
  if (crops.length)
    return [
      ...messages.slice(0, -1),
      { ...last, content },
      { role: "user" as const, content: crops },
    ];
}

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
