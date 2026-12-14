import { setTimeout as delay } from "node:timers/promises";
import { AwsClient } from "aws4fetch";

/** Private object storage for image bytes (S3-compatible in production). */
export interface ObjectStore {
  /** Idempotent: writing the same key again with the same bytes is harmless. */
  put(
    key: string,
    body: Uint8Array,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void>;
  /** Returns undefined when the object does not exist. */
  get(key: string, signal?: AbortSignal): Promise<Uint8Array | undefined>;
  /**
   * Writes and reads back a small object under the prefix: fails when the bucket is
   * unreachable or the credentials cannot do what the service needs.
   */
  check(): Promise<void>;
}

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Key prefix inside the bucket, e.g. "ai-tutor/". */
  prefix?: string;
}

const RETRIES = 3;
const TIMEOUT_MS = 15_000;

const discardBody = (response: Response) =>
  response.body?.cancel().catch(() => {});

/**
 * Path-style S3 over fetch with SigV4 (works with AWS S3, MinIO and most compatible
 * stores). Transient failures are retried; content-addressed keys make that safe.
 */
export function s3ObjectStore(
  config: S3Config,
  fetcher: typeof fetch = fetch,
): ObjectStore {
  const client = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    region: config.region,
    service: "s3",
    retries: 0,
  });
  const base = config.endpoint.replace(/\/+$/, "");
  const url = (key = "") =>
    `${base}/${encodeURIComponent(config.bucket)}/` +
    ((config.prefix ?? "") + key).split("/").map(encodeURIComponent).join("/");
  // A caller's signal (a stopped or abandoned turn) ends the request and its retries.
  const send = async (
    target: string,
    init: RequestInit,
    signal?: AbortSignal,
  ) => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= RETRIES; attempt++) {
      signal?.throwIfAborted();
      try {
        const signed = await client.sign(target, init);
        const response = await fetcher(signed, {
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
            : AbortSignal.timeout(TIMEOUT_MS),
        });
        // 4xx other than throttling will not change on retry.
        if (response.status < 500 && response.status !== 429) return response;
        await discardBody(response);
        lastError = new Error(`object store responded ${response.status}`);
      } catch (error) {
        signal?.throwIfAborted();
        lastError = error;
      }
      if (attempt < RETRIES)
        await delay(200 * 2 ** attempt, undefined, { signal });
    }
    throw lastError;
  };
  return {
    async put(key, body, contentType, signal) {
      const response = await send(
        url(key),
        {
          method: "PUT",
          body: new Uint8Array(body),
          headers: { "Content-Type": contentType },
        },
        signal,
      );
      await discardBody(response);
      if (!response.ok)
        throw new Error(`object store write failed: ${response.status}`);
    },
    async get(key, signal) {
      const response = await send(url(key), { method: "GET" }, signal);
      if (response.status === 404) {
        await discardBody(response);
        return undefined;
      }
      if (!response.ok) {
        await discardBody(response);
        throw new Error(`object store read failed: ${response.status}`);
      }
      return new Uint8Array(await response.arrayBuffer());
    },
    async check() {
      const probe = new TextEncoder().encode("ok");
      await this.put("health-check", probe, "text/plain");
      const read = await this.get("health-check");
      if (!read || Buffer.compare(Buffer.from(read), Buffer.from(probe)) !== 0)
        throw new Error("object store check object did not read back");
      // A missing object must read as 404, not 403: without s3:ListBucket every
      // missing image would look like a store outage.
      try {
        if ((await this.get("health-check-missing")) !== undefined)
          throw new Error(
            "object store check: unexpected health-check-missing object",
          );
      } catch (error) {
        if (/ 403$/.test((error as Error).message))
          throw new Error(
            "object store answers 403 for a missing object: grant s3:ListBucket on the bucket",
          );
        throw error;
      }
    },
  };
}

/** In-process store for tests and tools; records operations for assertions. */
export class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<
    string,
    { body: Uint8Array; contentType: string }
  >();
  puts = 0;
  failNextPuts = 0;
  async put(
    key: string,
    body: Uint8Array,
    contentType: string,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    if (this.failNextPuts > 0) {
      this.failNextPuts--;
      throw new Error("synthetic object store failure");
    }
    this.puts++;
    this.objects.set(key, { body: new Uint8Array(body), contentType });
  }
  async get(key: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const object = this.objects.get(key);
    return object && new Uint8Array(object.body);
  }
  async check() {}
}
