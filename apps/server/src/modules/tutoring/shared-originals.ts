import { createHash } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";
import { CHAT_IMAGE_MAX_CHARS } from "@ai-tutor/shared";
import { chatImageSchema } from "@ai-tutor/shared/schemas";
import { AppError } from "../../http/errors";
import {
  learningBaseUrl,
  LEARNING_CALLBACK_TIMEOUT_MS,
  LEARNING_TOKEN_HEADER,
} from "./learning-tools";
import { readCallbackJson } from "./learning-response";
import type { ObjectStore } from "../../infra/storage/object-store";

// Only image slots use these representations; arbitrary chat text is never decoded.
// original:<uuid> is held by the BFF (shared originals); blob:<mime>:<sha256> is held
// by AI Tutor in its private object store, under the owner's own key space.
const prefix = "original:";
const blobPrefix = "blob:";
const BLOB = /^blob:(image\/[a-z0-9.+-]{1,40}):([a-f0-9]{64})$/;
const DATA_URL =
  /^data:(image\/[A-Za-z0-9.+-]{1,40});base64,([A-Za-z0-9+/]*={0,2})$/;
const unavailable = () =>
  new AppError(
    503,
    "SHARED_ORIGINAL_UNAVAILABLE",
    "原图暂不可用，请重新加载后重试",
  );
const storeUnavailable = () =>
  new AppError(503, "IMAGE_STORE_UNAVAILABLE", "图片存储暂不可用，请稍后重试");
export function imageIdOf(value: string) {
  if (!value.startsWith(prefix)) return undefined;
  const id = z.uuid().safeParse(value.slice(prefix.length));
  if (!id.success) throw unavailable();
  return id.data;
}
/** The stored reference in an image slot, or undefined for inline image data. */
export function imageRefOf(value: string) {
  if (value.startsWith(prefix)) return prefix + imageIdOf(value);
  if (!value.startsWith(blobPrefix)) return undefined;
  if (!BLOB.test(value)) throw unavailable();
  return value;
}

/** The owner's private key space in the object store. */
export interface ImageVault {
  store: ObjectStore;
  owner: string;
}
export function blobKey(owner: string, sha256: string) {
  const space = createHash("sha256").update(owner).digest("hex");
  return `images/${space}/${sha256}`;
}
/** The reference persisted for image bytes stored under their SHA-256. */
export function blobReference(mimeType: string, sha256: string) {
  return `${blobPrefix}${mimeType}:${sha256}`;
}

// The callback answers with the image plus a small JSON envelope.
const CALLBACK_ENVELOPE_BYTES = 1024;
// One operation restores at most this many shared originals.
const MAX_ORIGINAL_READS = 80;
// AI Tutor's own objects are fetched a few at a time up front.
const BLOB_READ_BATCH_SIZE = 4;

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
  vault?: ImageVault,
) {
  const token = c.req.header(LEARNING_TOKEN_HEADER);
  const attach = c.req.header("X-Ruoyu-Shared-Originals") === "1";
  if (!base || !token || !/^[a-f0-9]{64}$/.test(token)) {
    if (attach) throw unavailable();
    return vault
      ? new SharedOriginals(
          conversationId,
          undefined,
          undefined,
          false,
          c.req.raw.signal,
          vault,
        )
      : undefined;
  }
  return new SharedOriginals(
    conversationId,
    base,
    token,
    attach,
    c.req.raw.signal,
    vault,
  );
}

/**
 * Request-local image references for exactly one authorized conversation and owner:
 * BFF-held shared originals and, with a vault, AI Tutor's own objects. Never serialized.
 */
export class SharedOriginals {
  private reads = 0;
  /** reference → image data URL */
  private readonly images = new Map<string, string>();
  /** image key (data URL without padding) → reference */
  private readonly ids = new Map<string, string>();
  constructor(
    readonly conversationId: string,
    private base: string | undefined,
    private token: string | undefined,
    private attach: boolean,
    private signal: AbortSignal,
    private readonly vault?: ImageVault,
  ) {}

  useExecutionSignal(signal: AbortSignal): void {
    this.signal = signal;
  }

  private async post(
    action: "attach" | "read",
    input: { image: string } | { imageId: string },
  ) {
    if (!this.base || !this.token) throw unavailable();
    let response: Response | undefined;
    try {
      response = await fetch(
        new URL(`originals/${action}`, learningBaseUrl(this.base)),
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.any([
            this.signal,
            AbortSignal.timeout(LEARNING_CALLBACK_TIMEOUT_MS),
          ]),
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
        action === "read"
          ? CHAT_IMAGE_MAX_CHARS + CALLBACK_ENVELOPE_BYTES
          : CALLBACK_ENVELOPE_BYTES,
      );
    } catch {
      throw unavailable();
    } finally {
      await response?.body?.cancel().catch(() => {});
    }
  }

  /** A student's original: attached to the BFF when it holds originals, else kept. */
  async register(image: string) {
    if (this.ids.has(imageKey(image))) return;
    if (!this.attach) return this.keep(image);
    const result = z
      .object({ imageId: z.uuid() })
      .safeParse(await this.post("attach", { image }));
    if (!result.success) throw unavailable();
    this.images.set(prefix + result.data.imageId, image);
    this.ids.set(imageKey(image), prefix + result.data.imageId);
  }

  /**
   * Store an image AI Tutor holds (crops, tool images, originals without a BFF holder)
   * in the owner's object space, content-addressed: the same bytes reuse one object.
   * Without a vault the image stays inline.
   */
  async keep(image: string) {
    if (!this.vault || this.ids.has(imageKey(image))) return;
    const match = DATA_URL.exec(image);
    if (!match) throw new AppError(400, "INVALID_IMAGE", "图片格式无效");
    // Media types are case-insensitive; references use the lowercase form.
    match[1] = match[1].toLowerCase();
    // New uploads are canonical (checked with the request); earlier history may not
    // be, and is stored as its bytes.
    const bytes = Buffer.from(match[2], "base64");
    const hash = createHash("sha256").update(bytes).digest("hex");
    const ref = blobReference(match[1], hash);
    try {
      await this.vault.store.put(
        blobKey(this.vault.owner, hash),
        bytes,
        match[1],
        this.signal,
      );
    } catch (error) {
      if (this.signal.aborted) throw error;
      console.error("image store: write failed", error);
      throw storeUnavailable();
    }
    this.images.set(ref, `data:${match[1]};base64,${bytes.toString("base64")}`);
    this.ids.set(imageKey(image), ref);
  }

  /** Whether new uploads are stored by AI Tutor as bytes (not held by the BFF). */
  storesBytes() {
    return !!this.vault && !this.attach;
  }

  /** Whether an image already has a reference in this operation. */
  known(image: string) {
    return this.ids.has(imageKey(image));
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
    const ref = this.ids.get(imageKey(image));
    if (ref) return ref;
    // With a vault, image bytes are never persisted inline: a missed keep() is a bug.
    if (this.vault && image.startsWith("data:"))
      throw new Error("Image persisted before it was stored");
    return image;
  }
  cached(ref: string) {
    const image = this.images.get(ref);
    if (!image) throw unavailable();
    return image;
  }
  async read(ref: string) {
    if (this.images.has(ref)) return;
    if (ref.startsWith(blobPrefix)) return this.readBlob(ref);
    const id = imageIdOf(ref);
    if (!id) throw unavailable();
    if (++this.reads > MAX_ORIGINAL_READS)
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
    this.images.set(ref, result.data.image);
    this.ids.set(imageKey(result.data.image), ref);
  }

  // The key space is the operation's owner: another student's reference never resolves,
  // and the bytes must match the content address.
  private async readBlob(ref: string) {
    const match = BLOB.exec(ref);
    if (!match || !this.vault) throw unavailable();
    let bytes: Uint8Array | undefined;
    try {
      bytes = await this.vault.store.get(
        blobKey(this.vault.owner, match[2]),
        this.signal,
      );
    } catch (error) {
      if (this.signal.aborted) throw error;
      // The status in the message tells an outage (5xx) from a policy problem (403).
      console.error(
        `image store: read of ${match[2]} failed: ${(error as Error).message}`,
      );
      throw storeUnavailable();
    }
    if (
      !bytes ||
      createHash("sha256").update(bytes).digest("hex") !== match[2]
    ) {
      // AI Tutor's own object, not a BFF original: point operators at the bucket.
      console.error(
        `image store: object ${match[2]} is ${bytes ? "corrupt" : "missing"}`,
      );
      throw new AppError(404, "IMAGE_NOT_FOUND", "图片已不可用");
    }
    const image = `data:${match[1]};base64,${Buffer.from(bytes).toString("base64")}`;
    this.images.set(ref, image);
    this.ids.set(imageKey(image), ref);
  }
}

export function restoredImage(image: string, originals?: SharedOriginals) {
  const ref = imageRefOf(image);
  if (!ref) return image;
  if (!originals) throw unavailable();
  return originals.cached(ref);
}

export async function restoreImages<T extends { image?: string }>(
  items: T[],
  originals?: SharedOriginals,
): Promise<T[]> {
  // AI Tutor's own objects are fetched a few at a time up front; shared originals
  // keep their sequential, budgeted reads below.
  const blobs = [
    ...new Set(
      items
        .map((item) => item.image)
        .filter((image): image is string => !!image?.startsWith(blobPrefix)),
    ),
  ];
  if (blobs.length) {
    if (!originals) throw unavailable();
    for (let start = 0; start < blobs.length; start += BLOB_READ_BATCH_SIZE)
      await Promise.all(
        blobs
          .slice(start, start + BLOB_READ_BATCH_SIZE)
          .map((ref) => originals.read(ref)),
      );
  }
  const result: T[] = [];
  for (const item of items) {
    const ref = item.image && imageRefOf(item.image);
    if (!ref) {
      result.push(item);
      continue;
    }
    if (!originals) throw unavailable();
    await originals.read(ref);
    result.push({ ...item, image: originals.cached(ref) });
  }
  return result;
}
