import { getConnInfo } from "@hono/node-server/conninfo";
import { isIP } from "node:net";
import type { MiddlewareHandler } from "hono";
import { API_PREFIX } from "@ai-tutor/shared";
import { AppError, errorBody } from "./errors";

// A capacity rejection happens before any model work and is retried automatically as
// documented; it must not lock other students behind the same BFF out of the model
// budget. Per-owner rejections are not retried and stay counted.
const REFUNDED = "TUTORING_BUSY";

interface RateLimitOptions {
  requestsPerMinute?: number;
  trustProxy?: boolean;
  now?: () => number;
}

const WINDOW_MS = 60_000;
const MAX_CLIENTS = 10_000;
// Requests allowed per minute when the deployment configures no limit.
const DEFAULT_REQUESTS_PER_MINUTE = 30;
// The Retry-After header counts whole seconds and never announces less than one.
const MS_PER_SECOND = 1000;
const MIN_RETRY_AFTER_SECONDS = 1;
const MODEL_PATHS = new Set([
  API_PREFIX + "/repractice/assess",
  `${API_PREFIX}/problems/recognize`,
  `${API_PREFIX}/problems/solve`,
  `${API_PREFIX}/problems/analyze-images`,
  `${API_PREFIX}/tutoring/chat`,
  `${API_PREFIX}/tutoring/title`,
]);
const MODEL_TEST_PATH = new RegExp(`^${API_PREFIX}/llm/models/[^/]+/test$`);
const RESUME_PATH = new RegExp(
  `^${API_PREFIX}/tutoring/executions/[^/]+/resume$`,
);

export function llmRateLimit(
  options: RateLimitOptions = {},
): MiddlewareHandler {
  const limit = options.requestsPerMinute ?? DEFAULT_REQUESTS_PER_MINUTE;
  const now = options.now ?? Date.now;
  // shortcut: counters are per process; use a shared gateway before running multiple instances.
  const clients = new Map<string, { count: number; expiresAt: number }>();
  let nextCleanup = 0;

  return async (c, next) => {
    const path = c.req.path.replace(/\/+$/, "");
    const usesModel =
      MODEL_PATHS.has(path) ||
      MODEL_TEST_PATH.test(path) ||
      RESUME_PATH.test(path);
    if (c.req.method !== "POST" || !usesModel) return next();

    const time = now();
    if (time >= nextCleanup) {
      for (const [key, value] of clients) {
        if (value.expiresAt <= time) clients.delete(key);
      }
      nextCleanup = time + WINDOW_MS;
    }

    const peer =
      c.env?.incoming || c.env?.server?.incoming
        ? getConnInfo(c).remote.address?.replace(/^::ffff:/, "")
        : undefined;
    const forwarded = c.req.header("X-Real-IP");
    const isLoopback = peer === "127.0.0.1" || peer === "::1";
    const client =
      options.trustProxy && isLoopback && forwarded && isIP(forwarded)
        ? forwarded
        : (peer ?? "unknown");
    let bucket = clients.get(client);
    if (bucket && bucket.expiresAt <= time) bucket = undefined;
    if (
      (!bucket && clients.size >= MAX_CLIENTS) ||
      (bucket && bucket.count >= limit)
    ) {
      c.header(
        "Retry-After",
        String(
          Math.max(
            MIN_RETRY_AFTER_SECONDS,
            Math.ceil(
              ((bucket?.expiresAt ?? nextCleanup) - time) / MS_PER_SECOND,
            ),
          ),
        ),
      );
      c.header("Cache-Control", "no-store");
      return c.json(errorBody("RATE_LIMITED", "请求太频繁，请稍后再试"), 429);
    }
    if (!bucket) {
      bucket = { count: 0, expiresAt: time + WINDOW_MS };
      clients.set(client, bucket);
    }
    bucket.count++;
    const charged = bucket;
    await next();
    if (
      c.error instanceof AppError &&
      c.error.code === REFUNDED &&
      clients.get(client) === charged
    )
      charged.count = Math.max(0, charged.count - 1);
  };
}
