import type { Context } from "hono";
import { z } from "zod";
import { CHAT_IMAGE_MAX_CHARS } from "@ai-tutor/shared";
import { chatImageSchema } from "@ai-tutor/shared/schemas";
import { AppError } from "../../http/errors";
import { learningBaseUrl, LEARNING_TOKEN_HEADER } from "./learning-tools";
import { readCallbackJson } from "./learning-response";

// Only image slots use this representation; arbitrary chat text is never decoded.
const prefix = "original:";
const unavailable = () =>
  new AppError(
    503,
    "SHARED_ORIGINAL_UNAVAILABLE",
    "原图暂不可用，请重新加载后重试",
  );
export function imageIdOf(value: string) {
  if (!value.startsWith(prefix)) return undefined;
  const id = z.uuid().safeParse(value.slice(prefix.length));
  if (!id.success) throw unavailable();
  return id.data;
}

// Padding is optional in legacy callers. Keep media type in the key and never
// use permissive base64 decoding to equate invalid inputs with valid photos.
function imageKey(image: string) {
  return image.replace(/={1,2}$/, "");
}
export function sameOriginal(a?: string, b?: string) {
  return a === b || (!!a && !!b && imageKey(a) === imageKey(b));
}

export function operationOriginals(
  c: Context,
  base: string | undefined,
  conversationId: string,
) {
  const token = c.req.header(LEARNING_TOKEN_HEADER);
  const attach = c.req.header("X-Ruoyu-Shared-Originals") === "1";
  if (!base || !token || !/^[a-f0-9]{64}$/.test(token)) {
    if (attach) throw unavailable();
    return undefined;
  }
  return new SharedOriginals(
    conversationId,
    base,
    token,
    attach,
    c.req.raw.signal,
  );
}

/** Request-local, scoped to exactly one authorized conversation. Never serialized. */
export class SharedOriginals {
  private reads = 0;
  private readonly images = new Map<string, string>();
  private readonly ids = new Map<string, string>();
  constructor(
    readonly conversationId: string,
    private base: string,
    private token: string,
    private attach: boolean,
    private signal: AbortSignal,
  ) {}

  useExecutionSignal(signal: AbortSignal): void {
    this.signal = signal;
  }

  private async post(
    action: "attach" | "read",
    input: { image: string } | { imageId: string },
  ) {
    let response: Response | undefined;
    try {
      response = await fetch(
        new URL(`originals/${action}`, learningBaseUrl(this.base)),
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.any([this.signal, AbortSignal.timeout(15000)]),
          headers: {
            [LEARNING_TOKEN_HEADER]: this.token,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            conversationId: this.conversationId,
            ...input,
          }),
        },
      );
      return await readCallbackJson(
        response,
        action === "read" ? CHAT_IMAGE_MAX_CHARS + 1024 : 1024,
      );
    } catch {
      throw unavailable();
    } finally {
      await response?.body?.cancel().catch(() => {});
    }
  }

  async register(image: string) {
    if (!this.attach || this.ids.has(imageKey(image))) return;
    const result = z
      .object({ imageId: z.uuid() })
      .safeParse(await this.post("attach", { image }));
    if (!result.success) throw unavailable();
    this.images.set(result.data.imageId, image);
    this.ids.set(imageKey(image), result.data.imageId);
  }
  // The durable receipt hashes the model input. The BFF may restore the same
  // bytes with standard base64 padding even if the original caller omitted it.
  modelImage(image: string) {
    const key = imageKey(image);
    if (!this.ids.has(key)) return image;
    const n = key.length - key.indexOf(",") - 1;
    return key + "=".repeat((4 - (n % 4)) % 4);
  }
  stored(image: string) {
    const id = this.ids.get(imageKey(image));
    return id ? prefix + id : image;
  }
  cached(id: string) {
    const image = this.images.get(id);
    if (!image) throw unavailable();
    return image;
  }
  async read(id: string) {
    if (!z.uuid().safeParse(id).success) throw unavailable();
    if (this.images.has(id)) return;
    if (++this.reads > 80)
      throw new AppError(
        413,
        "SHARED_ORIGINAL_READ_LIMIT",
        "需要恢复的原图超过上限",
      );
    const result = z
      .object({
        image: chatImageSchema.regex(
          /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/,
        ),
      })
      .safeParse(await this.post("read", { imageId: id }));
    if (!result.success) throw unavailable();
    this.images.set(id, result.data.image);
    this.ids.set(imageKey(result.data.image), id);
  }
}

export function restoredImage(image: string, originals?: SharedOriginals) {
  const id = imageIdOf(image);
  if (!id) return image;
  if (!originals) throw unavailable();
  return originals.cached(id);
}

export async function restoreImages<T extends { image?: string }>(
  items: T[],
  originals?: SharedOriginals,
): Promise<T[]> {
  const result: T[] = [];
  for (const item of items) {
    const id = item.image && imageIdOf(item.image);
    if (!id) {
      result.push(item);
      continue;
    }
    if (!originals) throw unavailable();
    await originals.read(id);
    result.push({ ...item, image: originals.cached(id) });
  }
  return result;
}
