import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { AwsClient } from "aws4fetch";
import { s3ObjectStore } from "../src/infra/storage/object-store";
import { loadConfig } from "../src/config";
import { TEST_STORAGE_ENV } from "./support/database";

const config = { endpoint: "http://s3.test", region: "us-east-1", bucket: "bucket", accessKeyId: "id", secretAccessKey: "secret", prefix: "env/" };

test("S3 requests are signed, path-style, retried on 5xx and throttling, and not on other 4xx", async () => {
  const seen: { method: string; url: string; auth: boolean }[] = [];
  let responses: number[] = [];
  const fetcher = (async (request: Request) => {
    seen.push({ method: request.method, url: request.url, auth: /^AWS4-HMAC-SHA256 /.test(request.headers.get("Authorization") ?? "") });
    const status = responses.shift() ?? 200;
    return new Response(status === 200 && request.method === "GET" ? new Uint8Array([7, 8]) : null, { status });
  }) as typeof fetch;
  const store = s3ObjectStore(config, fetcher);
  responses = [503, 429, 200];
  await store.put("images/a b/c", new Uint8Array([1]), "image/png");
  assert.deepEqual(seen.map((s) => s.method), ["PUT", "PUT", "PUT"]);
  assert.equal(seen[0].url, "http://s3.test/bucket/env/images/a%20b/c");
  assert.ok(seen.every((s) => s.auth));
  seen.length = 0;
  responses = [403];
  await assert.rejects(store.put("k", new Uint8Array([1]), "image/png"), /403/);
  assert.equal(seen.length, 1);
  seen.length = 0;
  responses = [500, 500, 500];
  await assert.rejects(store.get("k"), /500/);
  assert.equal(seen.length, 3);
  responses = [404];
  assert.equal(await store.get("k"), undefined);
  responses = [200];
  assert.deepEqual(await store.get("k"), new Uint8Array([7, 8]));
  seen.length = 0;
  responses = [200, 200];
  // The check writes and reads back a probe object; the fake returns other bytes.
  await assert.rejects(store.check(), /did not read back/);
  assert.deepEqual(seen.map((s) => [s.method, s.url]), [["PUT", "http://s3.test/bucket/env/health-check"], ["GET", "http://s3.test/bucket/env/health-check"]]);
  // Without s3:ListBucket a missing object reads as 403: refused at startup.
  const probe = s3ObjectStore(config, (async (request: Request) => request.method === "PUT" ? new Response(null) : request.url.endsWith("/health-check") ? new Response("ok") : new Response(null, { status: responses.shift() ?? 404 })) as typeof fetch);
  responses = [403];
  await assert.rejects(probe.check(), /s3:ListBucket/);
  responses = [404];
  await probe.check();
});

// Runs against a real S3-compatible store when one is configured (CI starts MinIO).
const endpoint = process.env.TEST_S3_ENDPOINT;
test("a real S3-compatible store writes, reads back identical bytes and rejects bad credentials", { skip: !endpoint && "TEST_S3_ENDPOINT not set" }, async () => {
  const credentials = { accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? "minioadmin", secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? "minioadmin" };
  const bucket = `ai-tutor-test-${randomBytes(4).toString("hex")}`;
  const admin = new AwsClient({ ...credentials, region: "us-east-1", service: "s3" });
  assert.equal((await admin.fetch(`${endpoint}/${bucket}`, { method: "PUT" })).status, 200);
  const store = s3ObjectStore({ endpoint: endpoint!, region: "us-east-1", bucket, prefix: "t/", ...credentials });
  try {
    await store.check();
    const bytes = new Uint8Array(randomBytes(64 * 1024));
    await store.put("images/x/y", bytes, "image/png");
    await store.put("images/x/y", bytes, "image/png");
    assert.deepEqual(await store.get("images/x/y"), bytes);
    assert.equal(await store.get("images/x/missing"), undefined);
    await store.check();
    await assert.rejects(s3ObjectStore({ endpoint: endpoint!, region: "us-east-1", bucket, accessKeyId: credentials.accessKeyId, secretAccessKey: "wrong" }).check(), /403/);
    await assert.rejects(s3ObjectStore({ endpoint: endpoint!, region: "us-east-1", bucket: `${bucket}-missing`, ...credentials }).check(), /404/);
  } finally {
    await admin.fetch(`${endpoint}/${bucket}/t/images/x/y`, { method: "DELETE" });
    await admin.fetch(`${endpoint}/${bucket}/t/health-check`, { method: "DELETE" });
    await admin.fetch(`${endpoint}/${bucket}`, { method: "DELETE" });
  }
});

test("a caller's abort ends an S3 request without further retries", async () => {
  let calls = 0;
  const controller = new AbortController();
  const fetcher = (async () => { calls++; return new Response(null, { status: 503 }); }) as unknown as typeof fetch;
  const store = s3ObjectStore(config, fetcher);
  // Aborted during the backoff wait: it ends at once, not after the wait.
  setTimeout(() => controller.abort(), 50);
  const started = Date.now();
  await assert.rejects(store.put("k", new Uint8Array([1]), "image/png", controller.signal), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 300);
});

test("an S3 prefix may not contain dot segments", () => {
  for (const S3_PREFIX of ["../", "./", "a/../", "a/./"])
    assert.throws(() => loadConfig({ LLM_API_KEY: "k", ...TEST_STORAGE_ENV, S3_PREFIX }), /S3_PREFIX/);
  assert.equal(loadConfig({ LLM_API_KEY: "k", ...TEST_STORAGE_ENV, S3_PREFIX: "env.v2/a_b/" }).S3_PREFIX, "env.v2/a_b/");
});
