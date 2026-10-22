import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config";

const base = { LLM_API_KEY: "synthetic-key", AUTH_JWT_SECRET: "test-only-secret-at-least-32-characters" };

test("LLM protection has safe defaults and rejects invalid limits and proxy flags", () => {
  const config = loadConfig(base);
  assert.equal(config.LLM_REQUESTS_PER_MINUTE, 30);
  assert.equal(config.LLM_DAILY_CALL_LIMIT, 1000);
  assert.equal(config.LLM_MAX_OUTPUT_TOKENS, 4096);
  assert.equal(config.LLM_TRUST_PROXY, false);
  for (const field of ["LLM_REQUESTS_PER_MINUTE", "LLM_DAILY_CALL_LIMIT", "LLM_MAX_OUTPUT_TOKENS"]) {
    for (const value of ["0", "-1", "1.5", "", "invalid", "Infinity", "1000001"]) {
      assert.throws(() => loadConfig({ ...base, [field]: value }), new RegExp(field));
    }
  }
  assert.throws(() => loadConfig({ ...base, LLM_TRUST_PROXY: "yes" }), /LLM_TRUST_PROXY/);
  assert.equal(loadConfig({ ...base, LLM_TRUST_PROXY: "true" }).LLM_TRUST_PROXY, true);
});

test("startup rejects missing or short JWT secrets without exposing their value", () => {
  assert.throws(() => loadConfig({ LLM_API_KEY: base.LLM_API_KEY }), /AUTH_JWT_SECRET/);
  assert.throws(() => loadConfig({ ...base, AUTH_JWT_SECRET: "short-private-value" }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /AUTH_JWT_SECRET/);
    assert.equal(error.message.includes("short-private-value"), false);
    return true;
  });
});

test("bootstrap requires both credentials and cookie security is parsed explicitly", () => {
  assert.throws(() => loadConfig({ ...base, AUTH_ADMIN_USERNAME: "admin" }), /AUTH_ADMIN/);
  assert.throws(() => loadConfig({ ...base, AUTH_ADMIN_PASSWORD: "test-only-password" }), /AUTH_ADMIN/);
  assert.equal(loadConfig({ ...base, AUTH_ADMIN_USERNAME: "", AUTH_ADMIN_PASSWORD: "" }).AUTH_ADMIN_USERNAME, undefined);
  assert.throws(() => loadConfig({ ...base, AUTH_ADMIN_USERNAME: "admin", AUTH_ADMIN_PASSWORD: "" }), /AUTH_ADMIN/);
  assert.throws(() => loadConfig({ ...base, AUTH_COOKIE_SECURE: "maybe" }), /AUTH_COOKIE_SECURE/);
  assert.equal(loadConfig({ ...base, AUTH_COOKIE_SECURE: "false" }).AUTH_COOKIE_SECURE, false);
  assert.equal(loadConfig({ ...base, AUTH_COOKIE_SECURE: "true" }).AUTH_COOKIE_SECURE, true);
});
