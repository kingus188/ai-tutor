import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthService } from "../src/modules/auth/auth.service";

const password = "Initial-Password42!";
const replacement = "Replacement-Password43!";
const options = { databasePath: ":memory:", jwtSecret: "concurrency-test-secret-at-least-32-characters", adminUsername: "admin", adminPassword: password };

test("revocation during hashing prevents administrator create and reset commits", async () => {
  const auth = createAuthService(options);
  try {
    const admin = await auth.login({ username: "admin", password });
    const student = await auth.register({ username: "student", displayName: "Student", password });
    const creating = auth.createUser(admin.token, { username: "pending", displayName: "Pending", password, roleIds: ["user"] });
    const resetting = auth.resetPassword(admin.token, student.session.user.id, replacement);
    auth.logout(admin.token);
    const outcomes = await Promise.allSettled([creating, resetting]);
    assert.equal(outcomes.every((result) => result.status === "rejected" && result.reason.code === "UNAUTHENTICATED"), true);
    const fresh = await auth.login({ username: "admin", password });
    assert.equal(auth.listUsers(fresh.session.user.id, "pending", 1, 20).total, 0);
    assert.ok((await auth.login({ username: "student", password })).token);
  } finally { auth.close(); }
});

test("five concurrent password failures persist lock and revoke sessions even after unlock", async () => {
  const auth = createAuthService(options);
  try {
    const admin = await auth.login({ username: "admin", password });
    const student = await auth.register({ username: "student", displayName: "Student", password });
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => auth.changePassword(student.token, { currentPassword: "wrong", newPassword: replacement })));
    assert.equal(results.every((result) => result.status === "rejected"), true);
    const locked = auth.listUsers(admin.session.user.id, "student", 1, 20).items[0]!;
    assert.equal(locked.failureCount, 5);
    await assert.rejects(auth.login({ username: "student", password }), { code: "ACCOUNT_LOCKED" });
    auth.unlock(admin.session.user.id, student.session.user.id);
    assert.throws(() => auth.authenticate(student.token), { code: "UNAUTHENTICATED" });
    assert.ok((await auth.login({ username: "student", password })).token);
  } finally { auth.close(); }
});

test("public hashing admission rejects overload and releases capacity afterward", async () => {
  const auth = createAuthService(options);
  try {
    const outcomes = await Promise.allSettled(Array.from({ length: 24 }, (_, index) => index % 2 === 0
      ? auth.login({ username: "missing", password })
      : auth.register({ username: `student${index}`, displayName: "Student", password })));
    assert.ok(outcomes.some((result) => result.status === "rejected" && result.reason.code === "AUTH_BUSY" && result.reason.status === 429));
    assert.ok((await auth.login({ username: "admin", password })).token);
  } finally { auth.close(); }
});
