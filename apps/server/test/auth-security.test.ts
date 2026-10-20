import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { assertStrongPassword, hashPassword, signToken, verifyPassword, verifyToken } from "../src/modules/auth/auth.security";
import { createAuthService } from "../src/modules/auth/auth.service";

const secret = "security-test-secret-at-least-32-characters";
const initial = "Initial-Password42!";

test("scrypt uses independent salts and constant-length hashes, never plaintext", async () => {
  const first = await hashPassword(initial); const second = await hashPassword(initial);
  assert.notEqual(first, second);
  assert.match(first, /^[a-f0-9]{32}:[a-f0-9]{128}$/);
  assert.equal(first.includes(initial), false);
  assert.equal(await verifyPassword(initial, first), true);
  assert.equal(await verifyPassword("Wrong-Password42!", first), false);
});

test("strength policy rejects every missing character class and size boundary", () => {
  for (const password of ["Short-12!", "lowercase-only42!", "UPPERCASE-ONLY42!", "Missing-Digits!!", "MissingSymbols42", "A1!" + "a".repeat(126)]) {
    assert.throws(() => assertStrongPassword(password), { code: "WEAK_PASSWORD" });
  }
  assert.doesNotThrow(() => assertStrongPassword("Aa1!" + "b".repeat(8)));
  assert.doesNotThrow(() => assertStrongPassword("Aa1!" + "b".repeat(124)));
});

test("JWT requires HS256, bounded tokens, valid signature, and strict expiry", () => {
  const now = Date.UTC(2026, 0, 1);
  const claims = { sid: "session", sub: "user", exp: now / 1000 + 60 };
  const token = signToken(claims, secret);
  assert.deepEqual(verifyToken(token, secret, now), claims);
  for (const candidate of [undefined, "x".repeat(2049), `${token}x`, token.replace(/.$/, "!"), "e30.e30."]) {
    assert.throws(() => verifyToken(candidate, secret, now), { code: "UNAUTHENTICATED" });
  }
  assert.throws(() => verifyToken(token, secret, now + 60000), { code: "UNAUTHENTICATED" });
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const input = `${header}.${body}`;
  const algorithmConfusion = `${input}.${createHmac("sha256", secret).update(input).digest("base64url")}`;
  assert.throws(() => verifyToken(algorithmConfusion, secret, now), { code: "UNAUTHENTICATED" });
});

test("password history retains exactly three prior passwords; concurrent changes cannot overwrite", async () => {
  const auth = createAuthService({ databasePath: ":memory:", jwtSecret: secret, adminUsername: "admin", adminPassword: initial });
  try {
    const passwords = [initial, "Replacement-Password43!", "Replacement-Password44!", "Replacement-Password45!", "Replacement-Password46!"];
    for (let index = 1; index < passwords.length; index++) {
      const loggedIn = await auth.login({ username: "admin", password: passwords[index - 1]! });
      for (let previous = Math.max(0, index - 4); previous < index; previous++) {
        await assert.rejects(auth.changePassword(loggedIn.token, { currentPassword: passwords[index - 1]!, newPassword: passwords[previous]! }), { code: "PASSWORD_REUSED" });
      }
      await auth.changePassword(loggedIn.token, { currentPassword: passwords[index - 1]!, newPassword: passwords[index]! });
      assert.throws(() => auth.authenticate(loggedIn.token), { code: "UNAUTHENTICATED" });
    }
    const current = await auth.login({ username: "admin", password: passwords[4]! });
    await auth.changePassword(current.token, { currentPassword: passwords[4]!, newPassword: initial });
    const first = await auth.login({ username: "admin", password: initial });
    const results = await Promise.allSettled([
      auth.changePassword(first.token, { currentPassword: initial, newPassword: "Concurrent-NewPassword47!" }),
      auth.changePassword(first.token, { currentPassword: initial, newPassword: "Concurrent-NewPassword48!" }),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  } finally { auth.close(); }
});
