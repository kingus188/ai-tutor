import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { handleError } from "../src/http/errors";
import { createAuthService } from "../src/modules/auth/auth.service";
import { adminRoutes, authRoutes } from "../src/modules/auth/auth.routes";

const PASSWORD = "Initial-Password42!";
const NEXT = "Changed-Password43!";
const DAY = 86400000;
function fixture() {
  let clock = Date.UTC(2026, 0, 1);
  const dir = mkdtempSync(join(tmpdir(), "ai-tutor-auth-"));
  const options = { databasePath: join(dir, "auth.sqlite"), jwtSecret: "test-secret-which-is-at-least-32-characters", adminUsername: "admin", adminPassword: PASSWORD, now: () => clock };
  let auth = createAuthService(options);
  const app = new Hono().onError(handleError);
  app.route("/auth", authRoutes(auth, { cookieSecure: true }));
  app.route("/admin", adminRoutes(auth));
  const request = (path: string, method = "GET", body?: unknown, cookie?: string) => app.request(path, { method, headers: { "Content-Type": "application/json", "X-Requested-With": "ai-tutor", ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const login = async (username = "admin", password = PASSWORD) => {
    const response = await request("/auth/login", "POST", { username, password });
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie")!;
    assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/i); assert.match(cookie, /Secure/); assert.match(cookie, /Path=\//);
    return { cookie: cookie.split(";")[0]!, session: await response.json() };
  };
  return { auth, app, options, request, login, advance: (ms: number) => { clock += ms; }, reopen: () => { auth.close(); auth = createAuthService(options); return auth; }, close: () => { auth.close(); rmSync(dir, { recursive: true, force: true }); } };
}
async function error(response: Response, status: number, code: string) {
  assert.equal(response.status, status); assert.equal((await response.json()).error.code, code);
}

test("bootstrap fails closed and requires a strong paired administrator credential", () => {
  assert.throws(() => createAuthService({ databasePath: ":memory:", jwtSecret: "short" }));
  assert.throws(() => createAuthService({ databasePath: ":memory:", jwtSecret: "a".repeat(32) }));
  assert.throws(() => createAuthService({ databasePath: ":memory:", jwtSecret: "a".repeat(32), adminUsername: "admin", adminPassword: "weak" }));
});

test("registration cannot elevate roles; names are case insensitive and sessions persist", async () => {
  const f = fixture();
  try {
    const registered = await f.request("/auth/register", "POST", { username: "Learner", displayName: "Student", password: PASSWORD });
    assert.equal(registered.status, 200);
    const session = await registered.json();
    assert.deepEqual(session.user.roles.map((role: { name: string }) => role.name), ["user"]);
    assert.equal("password" in session.user, false);
    await error(await f.request("/auth/register", "POST", { username: "learner", displayName: "Student", password: PASSWORD }), 409, "USERNAME_TAKEN");
    await error(await f.request("/auth/register", "POST", { username: "evil", displayName: "Evil", password: PASSWORD, roleIds: ["administrator"] }), 400, "INVALID_REQUEST");
    const { cookie } = await f.login("LEARNER");
    await error(await f.request("/admin/users", "GET", undefined, cookie), 403, "FORBIDDEN");
    f.options.adminPassword = NEXT;
    const reopened = f.reopen();
    assert.equal(reopened.authenticate(cookie.slice(cookie.indexOf("=") + 1)).session.user.id, session.user.id);
    const loggedIn = await reopened.login({ username: "admin", password: PASSWORD });
    assert.ok(loggedIn.token);
  } finally { f.close(); }
});

test("unsafe routes require custom CSRF header and JSON; tokens reject forgery", async () => {
  const f = fixture();
  try {
    await error(await f.app.request("/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "admin", password: PASSWORD }) }), 403, "CSRF_REJECTED");
    await error(await f.app.request("/auth/login", { method: "POST", headers: { "X-Requested-With": "ai-tutor", "Content-Type": "text/plain" }, body: "{}" }), 415, "JSON_REQUIRED");
    await error(await f.request("/auth/me"), 401, "UNAUTHENTICATED");
    const { cookie } = await f.login();
    await error(await f.request("/auth/me", "GET", undefined, `${cookie}forged`), 401, "UNAUTHENTICATED");
  } finally { f.close(); }
});

test("refresh rotates durably, logout revokes, and expiration respects absolute lifetime", async () => {
  const f = fixture();
  try {
    let { cookie } = await f.login();
    const old = cookie;
    let response = await f.request("/auth/refresh", "POST", {}, cookie);
    assert.equal(response.status, 200); cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    await error(await f.request("/auth/me", "GET", undefined, old), 401, "UNAUTHENTICATED");
    for (let hour = 1; hour <= 24; hour++) {
      f.advance(59 * 60000);
      response = await f.request("/auth/refresh", "POST", {}, cookie);
      assert.equal(response.status, 200); cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    }
    f.advance(60 * 60000);
    await error(await f.request("/auth/refresh", "POST", {}, cookie), 401, "UNAUTHENTICATED");
    ({ cookie } = await f.login());
    assert.equal((await f.request("/auth/logout", "POST", {}, cookie)).status, 200);
    await error(await f.request("/auth/me", "GET", undefined, cookie), 401, "UNAUTHENTICATED");
  } finally { f.close(); }
});

test("password change revokes all sessions and rejects current and recent passwords", async () => {
  const f = fixture();
  try {
    const first = await f.login(); const second = await f.login();
    await error(await f.request("/auth/password", "POST", { currentPassword: PASSWORD, newPassword: PASSWORD }, first.cookie), 400, "PASSWORD_REUSED");
    await error(await f.request("/auth/password", "POST", { currentPassword: "wrong", newPassword: NEXT }, first.cookie), 401, "INVALID_CREDENTIALS");
    assert.equal((await f.request("/auth/password", "POST", { currentPassword: PASSWORD, newPassword: NEXT }, first.cookie)).status, 200);
    await error(await f.request("/auth/me", "GET", undefined, second.cookie), 401, "UNAUTHENTICATED");
    const next = await f.login("admin", NEXT);
    await error(await f.request("/auth/password", "POST", { currentPassword: NEXT, newPassword: PASSWORD }, next.cookie), 400, "PASSWORD_REUSED");
  } finally { f.close(); }
});

test("five failures lock until administrator unlock; disable and reset revoke live sessions", async () => {
  const f = fixture();
  try {
    const admin = await f.login();
    const roles = await (await f.request("/admin/roles", "GET", undefined, admin.cookie)).json();
    const userRole = roles.find((role: { name: string }) => role.name === "user").id;
    const created = await (await f.request("/admin/users", "POST", { username: "student", displayName: "Student", password: PASSWORD, roleIds: [userRole] }, admin.cookie)).json();
    const student = await f.login("student");
    for (let attempt = 0; attempt < 5; attempt++) assert.notEqual((await f.request("/auth/login", "POST", { username: "student", password: "wrong" })).status, 200);
    await error(await f.request("/auth/login", "POST", { username: "student", password: PASSWORD }), 423, "ACCOUNT_LOCKED");
    await error(await f.request("/auth/me", "GET", undefined, student.cookie), 401, "UNAUTHENTICATED");
    assert.equal((await f.request(`/admin/users/${created.id}/unlock`, "POST", {}, admin.cookie)).status, 200);
    const fresh = await f.login("student");
    assert.equal((await f.request(`/admin/users/${created.id}/reset-password`, "POST", { password: NEXT }, admin.cookie)).status, 200);
    await error(await f.request("/auth/me", "GET", undefined, fresh.cookie), 401, "UNAUTHENTICATED");
    const changed = await f.login("student", NEXT);
    assert.equal((await f.request(`/admin/users/${created.id}`, "PATCH", { displayName: "Student", disabled: true, roleIds: [userRole] }, admin.cookie)).status, 200);
    await error(await f.request("/auth/me", "GET", undefined, changed.cookie), 401, "UNAUTHENTICATED");
  } finally { f.close(); }
});

test("idle lock, password warning and expiration have exact clock boundaries", async () => {
  const f = fixture();
  try {
    f.advance(75 * DAY);
    const session = await f.auth.login({ username: "admin", password: PASSWORD });
    assert.equal(session.session.user.passwordExpiring, true);
    f.advance(15 * DAY);
    await assert.rejects(f.auth.login({ username: "admin", password: PASSWORD }), { code: "PASSWORD_EXPIRED" });
  } finally { f.close(); }
  const idle = fixture();
  try { idle.advance(90 * DAY); await assert.rejects(idle.auth.login({ username: "admin", password: PASSWORD }), { code: "ACCOUNT_LOCKED" }); }
  finally { idle.close(); }
});

test("administration enforces self protection, reserved roles, references and live authorization", async () => {
  const f = fixture();
  try {
    const admin = await f.login();
    const roles = await (await f.request("/admin/roles", "GET", undefined, admin.cookie)).json();
    const adminRole = roles.find((r: {name:string}) => r.name === "administrator").id;
    const userRole = roles.find((r: {name:string}) => r.name === "user").id;
    await error(await f.request(`/admin/users/${admin.session.user.id}`, "DELETE", {}, admin.cookie), 409, "ADMIN_PROTECTED");
    await error(await f.request(`/admin/users/${admin.session.user.id}`, "PATCH", { displayName: "Admin", disabled: true, roleIds: [adminRole] }, admin.cookie), 409, "ADMIN_PROTECTED");
    await error(await f.request(`/admin/users/${admin.session.user.id}`, "PATCH", { displayName: "Admin", disabled: false, roleIds: [userRole] }, admin.cookie), 409, "ADMIN_PROTECTED");
    await error(await f.request("/admin/users?page=0", "GET", undefined, admin.cookie), 400, "INVALID_REQUEST");
    await error(await f.request("/admin/users", "POST", { username: "invalid-role", displayName: "Invalid", password: PASSWORD, roleIds: ["missing"] }, admin.cookie), 400, "INVALID_ROLES");
    await error(await f.request(`/admin/roles/${adminRole}`, "DELETE", {}, admin.cookie), 409, "RESERVED_ROLE");
    await error(await f.request(`/admin/roles/${userRole}`, "PATCH", { name: "renamed", description: "" }, admin.cookie), 409, "RESERVED_ROLE");
    const role = await (await f.request("/admin/roles", "POST", { name: "teacher", description: "Teaching" }, admin.cookie)).json();
    const editedRole = await f.request(`/admin/roles/${role.id}`, "PATCH", { name: "teacher", description: "Updated teaching permission" }, admin.cookie);
    assert.equal(editedRole.status, 200);
    assert.equal((await editedRole.json()).description, "Updated teaching permission");
    const other = await (await f.request("/admin/users", "POST", { username: "other", displayName: "Other", password: PASSWORD, roleIds: [adminRole, role.id] }, admin.cookie)).json();
    await error(await f.request(`/admin/users/${other.id}/reset-password`, "POST", { password: "weak" }, admin.cookie), 400, "WEAK_PASSWORD");
    await error(await f.request(`/admin/users/${other.id}/reset-password`, "POST", { password: PASSWORD }, admin.cookie), 400, "PASSWORD_REUSED");
    await error(await f.request(`/admin/roles/${role.id}`, "DELETE", {}, admin.cookie), 409, "ROLE_IN_USE");
    const otherLogin = await f.login("other");
    assert.equal((await f.request(`/admin/users/${other.id}`, "PATCH", { displayName: "Other", disabled: false, roleIds: [userRole] }, admin.cookie)).status, 200);
    await error(await f.request("/admin/users", "GET", undefined, otherLogin.cookie), 401, "UNAUTHENTICATED");
    const page = await (await f.request("/admin/users?q=OTHER&page=1&pageSize=1", "GET", undefined, admin.cookie)).json();
    assert.equal(page.total, 1); assert.equal(page.items[0].id, other.id);
    assert.equal((await f.request(`/admin/users/${other.id}`, "DELETE", {}, admin.cookie)).status, 200);
    assert.equal((await f.request(`/admin/roles/${role.id}`, "DELETE", {}, admin.cookie)).status, 200);
  } finally { f.close(); }
});
