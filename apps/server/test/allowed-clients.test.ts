import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { createAllowedClients, isAllowedClient } from "../src/modules/integration/allowed-clients";
import { TEST_DATABASE_URL } from "./support/database";

test("published BFF listener requires a valid source allowlist", () => {
  const base = { LLM_API_KEY: "synthetic-key", RUOYU_COMPAT_PORT: "8788", DATABASE_URL: TEST_DATABASE_URL };
  const local = loadConfig({ ...base, RUOYU_COMPAT_HOST: "127.0.0.1" });
  assert.deepEqual(local.RUOYU_COMPAT_ALLOWED_IPS, []);
  const published = loadConfig({ ...base, RUOYU_COMPAT_ALLOWED_IPS: " 192.168.31.20, 172.16.0.0/12 ,fd00::/8" });
  assert.equal(published.RUOYU_COMPAT_HOST, "0.0.0.0");
  assert.deepEqual(published.RUOYU_COMPAT_ALLOWED_IPS, ["192.168.31.20", "172.16.0.0/12", "fd00::/8"]);
  assert.equal(loadConfig({ ...base, RUOYU_COMPAT_PORT: "0", RUOYU_COMPAT_HOST: "::" }).RUOYU_COMPAT_PORT, 0);
  for (const env of [{}, { RUOYU_COMPAT_HOST: "::" }, { RUOYU_COMPAT_HOST: "localhost" }, { RUOYU_COMPAT_ALLOWED_IPS: "10.0.0.300" }, { RUOYU_COMPAT_ALLOWED_IPS: "10.0.0.0/33" }, { RUOYU_COMPAT_ALLOWED_IPS: "bff.lan" }])
    assert.throws(() => loadConfig({ ...base, ...env }), /RUOYU_COMPAT_/);
});

test("allowlist matches IPv4, IPv6, mapped addresses and CIDRs", () => {
  const list = createAllowedClients(["192.168.31.20", "172.16.0.0/12", "fd00::/8"]);
  for (const address of ["192.168.31.20", "::ffff:192.168.31.20", "172.17.0.1", "fd12::1", "127.0.0.1", "::ffff:127.0.0.1", "::1"])
    assert.equal(isAllowedClient(list, address), true, address);
  for (const address of ["192.168.31.21", "10.0.0.1", "fe80::1", "", "x"])
    assert.equal(isAllowedClient(list, address), false, address);
});

test("BFF source rejection precedes model work and cannot be spoofed by headers", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const model = new MockLanguageModelV4();
  const app = createApp({ model, allowedClients: createAllowedClients(["192.168.31.20"]) });
  const from = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
  const rejected = await app.request("/api/v1/tutoring/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "x" }] }) }, from("192.168.31.99"));
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).error.code, "CLIENT_REJECTED");
  assert.equal((await app.request("/health", {}, from("10.0.0.1"))).status, 403);
  assert.equal((await app.request("/health", { headers: { "X-Real-IP": "192.168.31.20", "X-Forwarded-For": "192.168.31.20" } }, from("10.0.0.1"))).status, 403);
  assert.equal((await app.request("/health")).status, 403);
  assert.equal(warn.mock.calls.length, 3);
  assert.equal(model.doGenerateCalls.length + model.doStreamCalls.length, 0);
  for (const address of ["::ffff:192.168.31.20", "127.0.0.1"])
    assert.equal((await app.request("/health", {}, from(address))).status, 200);
  assert.equal((await app.request("/api/v1/llm/usage", {}, from("192.168.31.20"))).status, 404);
  assert.equal((await app.request("/health", { headers: { Origin: "https://example.test" } }, from("192.168.31.20"))).status, 403);
});

test("encoded line terminators in the path do not skip the source allowlist", async (t) => {
  t.mock.method(console, "warn", () => {});
  const model = new MockLanguageModelV4();
  const app = createApp({ model, allowedClients: createAllowedClients(["192.168.31.20"]) });
  const from = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
  const paths = [
    "/health%0A",
    "/api/v1/models%0D",
    "/api/v1/models%E2%80%A9",
    "/api/v1/tutoring/memory%E2%80%A8",
    "/api/v1/missing%0A",
  ];
  for (const path of paths) {
    const rejected = await app.request(path, {}, from("192.168.31.99"));
    assert.equal(rejected.status, 403, path);
    assert.equal(rejected.headers.get("Cache-Control"), "no-store", path);
    assert.equal((await rejected.json()).error.code, "CLIENT_REJECTED", path);
    // Such a path names no route for an allowed source either: nothing behind the allowlist runs.
    assert.equal((await app.request(path, {}, from("192.168.31.20"))).status, 404, path);
  }
  assert.equal(model.doGenerateCalls.length + model.doStreamCalls.length, 0);
});
