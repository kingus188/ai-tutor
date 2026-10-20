import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config";

const base = { LLM_API_KEY: "synthetic-key", AUTH_JWT_SECRET: "test-only-secret-at-least-32-characters" };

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
