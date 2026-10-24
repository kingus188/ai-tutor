import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { handleError } from "../src/http/errors";
import { createAuthService } from "../src/modules/auth/auth.service";
import { createLearningContext } from "../src/modules/learning/learning.context";
import { createLearningRoutes } from "../src/modules/learning/learning.routes";
import { createApp } from "../src/app";
import type { LanguageModel } from "ai";

const password = "Initial-Password42!";
async function fixture() {
  let clock = Date.UTC(2026, 9, 20);
  const auth = createAuthService({ databasePath: ":memory:", jwtSecret: "learning-test-secret-at-least-32-characters", adminUsername: "admin", adminPassword: password, now: () => clock });
  const admin = await auth.login({ username: "admin", password });
  const learner = await auth.register({ username: "learner", displayName: "Learner", password });
  const teacher = await auth.register({ username: "teacher", displayName: "Teacher", password });
  const ctx = createLearningContext({ databasePath: ":memory:", auth, now: () => clock });
  const app = new Hono().onError(handleError).route("/learning", createLearningRoutes(ctx));
  const request = (path: string, method = "GET", body?: unknown, token = admin.token) => app.request(`/learning${path}`, { method, headers: { Cookie: `ai_tutor_session=${token}`, "X-Requested-With": "ai-tutor", "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const create = async (name = "学生") => {
    const response = await request("/students", "POST", { name, grade: "七年级", subjects: ["math"], accountIds: [learner.session.user.id] });
    assert.equal(response.status, 201); return response.json();
  };
  return { auth, ctx, admin, learner, teacher, request, create, advance: (days: number) => { clock += days * 86400000; }, close: () => { ctx.db.close(); auth.close(); } };
}

test("learner creation validates accounts atomically and nonadmins cannot mutate profiles", async () => {
  const f = await fixture(); try {
    assert.equal((await f.request("/students", "POST", { name: "学生", grade: "七年级", subjects: [], accountIds: ["missing"] })).status, 404);
    assert.deepEqual(await (await f.request("/students")).json(), []);
    const student = await f.create();
    assert.equal((await f.request(`/students/${student.id}`, "PATCH", { name: "改名" }, f.learner.token)).status, 403);
    assert.equal((await f.request(`/students/${student.id}`, "GET", undefined, f.teacher.token)).status, 403);
    assert.equal((await f.request(`/students/${student.id}`, "GET", undefined, f.learner.token)).status, 200);
  } finally { f.close(); }
});

test("mapping is idempotent, retains the last account and switches one default per account", async () => {
  const f = await fixture(); try {
    const a = await f.create("甲"); const b = await f.create("乙"); const uid = f.learner.session.user.id;
    for (let i = 0; i < 2; i++) assert.equal((await f.request(`/students/${a.id}/accounts/${uid}`, "POST", {})).status, 200);
    assert.equal((await f.request(`/students/${a.id}/accounts/${uid}`, "DELETE", {})).status, 409);
    assert.equal((await f.request(`/students/${a.id}/default`, "PUT", {}, f.learner.token)).status, 200);
    assert.equal((await f.request(`/students/${b.id}/default`, "PUT", {}, f.learner.token)).status, 200);
    const students = await (await f.request("/students", "GET", undefined, f.learner.token)).json();
    assert.equal(students.filter((s: { accounts: { userId: string; isDefault: boolean }[] }) => s.accounts.some((a) => a.userId === uid && a.isDefault)).length, 1);
  } finally { f.close(); }
});

test("staff membership is mutually exclusive and assignment transitions revoke teaching", async () => {
  const f = await fixture(); try {
    const student = await f.create(); const uid = f.teacher.session.user.id;
    assert.throws(() => f.ctx.requireStudent(f.learner.session.user, student.id, "teach"));
    assert.equal((await f.request("/staff", "POST", { userId: uid, kind: "teacher", subjects: ["math"], studentIds: [student.id] })).status, 201);
    f.ctx.requireStudent(f.teacher.session.user, student.id, "teach");
    assert.equal((await f.request("/staff", "POST", { userId: uid, kind: "assistant", subjects: ["math"], studentIds: [] })).status, 409);
    assert.equal((await f.request(`/staff/${uid}`, "PATCH", { subjects: ["english"], studentIds: [] })).status, 200);
    assert.throws(() => f.ctx.requireStudent(f.teacher.session.user, student.id, "teach"));
    assert.equal((await f.request(`/staff/${uid}`, "DELETE", {})).status, 200);
    assert.equal((await f.request("/staff", "POST", { userId: uid, kind: "assistant", subjects: ["math"], studentIds: [] })).status, 201);
  } finally { f.close(); }
});

test("subject grants use inclusive UTC boundaries and reject inverted or duplicate grants", async () => {
  const f = await fixture(); try {
    const s = await f.create();
    assert.equal((await f.request(`/students/${s.id}/subjects`, "PUT", { subjects: [{ subject: "math", startDate: "2026-10-20", endDate: "2026-10-21" }] })).status, 200);
    let result = await (await f.request(`/students/${s.id}`)).json(); assert.deepEqual(result.subjects, ["math"]);
    f.advance(1); let token = (await f.auth.login({ username: "admin", password })).token;
    result = await (await f.request(`/students/${s.id}`, "GET", undefined, token)).json(); assert.deepEqual(result.subjects, ["math"]);
    f.advance(1); token = (await f.auth.login({ username: "admin", password })).token;
    result = await (await f.request(`/students/${s.id}`, "GET", undefined, token)).json(); assert.deepEqual(result.subjects, []);
    assert.equal((await f.request(`/students/${s.id}/subjects`, "PUT", { subjects: [{ subject: "math", startDate: "2026-10-21", endDate: "2026-10-20" }] }, token)).status, 400);
    assert.equal((await f.request(`/students/${s.id}`, "PATCH", { subjects: ["math", "math"] }, token)).status, 400);
  } finally { f.close(); }
});

test("shared router rejects unauthenticated, cross-site and non-JSON writes", async () => {
  const f = await fixture(); try {
    assert.equal((await f.request("/students", "GET", undefined, "invalid")).status, 401);
    const app = new Hono().onError(handleError).route("/learning", createLearningRoutes(f.ctx));
    const cookie = `ai_tutor_session=${f.admin.token}`;
    const missingHeader = await app.request("/learning/students", { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: "{}" });
    assert.equal(missingHeader.status, 403);
    const crossSite = await app.request("/learning/students", { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", "X-Requested-With": "ai-tutor", "Sec-Fetch-Site": "cross-site" }, body: "{}" });
    assert.equal(crossSite.status, 403);
    const wrongType = await app.request("/learning/students", { method: "POST", headers: { Cookie: cookie, "Content-Type": "text/plain", "X-Requested-With": "ai-tutor" }, body: "{}" });
    assert.equal(wrongType.status, 415);
    assert.equal((await f.request("/students")).headers.get("Cache-Control"), "no-store");
  } finally { f.close(); }
});

test("nested transactions isolate caught failures and roll back released children with outer failures", async () => {
  const f = await fixture(); try {
    f.ctx.db.exec("CREATE TABLE learning_transaction_test(id TEXT PRIMARY KEY)");
    f.ctx.transaction(() => {
      f.ctx.db.prepare("INSERT INTO learning_transaction_test VALUES (?)").run("outer");
      assert.throws(() => f.ctx.transaction(() => {
        f.ctx.db.prepare("INSERT INTO learning_transaction_test VALUES (?)").run("failed-child");
        throw new Error("nested failure");
      }));
      f.ctx.transaction(() => { f.ctx.db.prepare("INSERT INTO learning_transaction_test VALUES (?)").run("child"); });
    });
    assert.deepEqual(f.ctx.db.prepare("SELECT id FROM learning_transaction_test ORDER BY id").all().map((r) => r.id), ["child", "outer"]);
    assert.throws(() => f.ctx.transaction(() => {
      f.ctx.transaction(() => { f.ctx.db.prepare("INSERT INTO learning_transaction_test VALUES (?)").run("rolled-back-child"); });
      throw new Error("outer failure");
    }));
    assert.equal(f.ctx.db.prepare("SELECT 1 FROM learning_transaction_test WHERE id='rolled-back-child'").get(), undefined);
    // No transaction is left open: BEGIN fails inside one. (isTransaction needs Node 22.16+.)
    assert.doesNotThrow(() => { f.ctx.db.exec("BEGIN"); f.ctx.db.exec("ROLLBACK"); });
  } finally { f.close(); }
});

test("student deletion preserves homework history and linked accounts cannot be deleted", async () => {
  const f = await fixture(); try {
    const student = await f.create();
    const app = createApp({ model: {} as LanguageModel, auth: f.auth, learning: f.ctx });
    f.ctx.db.prepare("INSERT INTO learning_homework VALUES (?,?,?,?,?,?,?,?,?)").run("task", student.id, "math", "normal", "assigned", null, null, "batch", "{}");
    const response = await f.request(`/students/${student.id}`, "DELETE", {});
    assert.equal(response.status, 409); assert.equal((await response.json()).error.code, "STUDENT_IN_USE");
    assert.equal(f.ctx.db.prepare("SELECT id FROM learning_homework WHERE id='task'").get()!.id, "task");
    const blocked = await app.request(`/api/v1/admin/users/${f.learner.session.user.id}`, { method: "DELETE", headers: { Cookie: `ai_tutor_session=${f.admin.token}`, "X-Requested-With": "ai-tutor", "Content-Type": "application/json" }, body: "{}" });
    assert.equal(blocked.status, 409); assert.equal((await blocked.json()).error.code, "USER_IN_USE");
    assert.equal((await f.request(`/students/${student.id}`, "PATCH", { name: "仍可编辑" })).status, 200);
  } finally { f.close(); }
});

test("revoking a session while its request body is pending prevents profile mutation", async () => {
  const f = await fixture(); try {
    const student = await f.create();
    const app = new Hono().onError(handleError).route("/learning", createLearningRoutes(f.ctx));
    let finish!: () => void;
    const body = new ReadableStream<Uint8Array>({ start(controller) { finish = () => { controller.enqueue(new TextEncoder().encode('{"name":"unauthorized"}')); controller.close(); }; } });
    const request = new Request(`http://localhost/learning/students/${student.id}`, { method: "PATCH", headers: { Cookie: `ai_tutor_session=${f.admin.token}`, "X-Requested-With": "ai-tutor", "Content-Type": "application/json" }, body, duplex: "half" } as RequestInit);
    const pending = app.fetch(request);
    f.auth.logout(f.admin.token); finish();
    assert.equal((await pending).status, 401);
    assert.equal(f.ctx.db.prepare("SELECT name FROM learning_students WHERE id=?").get(student.id)!.name, "学生");
  } finally { f.close(); }
});
