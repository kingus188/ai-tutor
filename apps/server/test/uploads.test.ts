import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { createAuthService } from "../src/modules/auth/auth.service";
import { createLearningContext } from "../src/modules/learning/learning.context";
import { createUploadRoutes } from "../src/modules/learning/uploads.routes";
import { handleError } from "../src/http/errors";
import { UploadService } from "../src/modules/learning/uploads.service";

const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=";
async function setup() {
  const auth = createAuthService({ databasePath: ":memory:", jwtSecret: "x".repeat(40), adminUsername: "admin", adminPassword: "Valid-Password-123" });
  const issued = await auth.login({ username: "admin", password: "Valid-Password-123" });
  const ctx = createLearningContext({ databasePath: ":memory:", auth });
  ctx.db.prepare("INSERT INTO learning_students VALUES (?,?,?,?,?)").run("student", "学生", "初一", JSON.stringify(["english"]), Date.now());
  const app = new Hono().route("/uploads", createUploadRoutes(ctx)); app.onError(handleError);
  ctx.db.prepare("INSERT INTO learning_student_subjects VALUES (?,?,?,?)").run("student", "english", "2020-01-01", null);
  const request = (path: string, method = "GET", body?: unknown, token = issued.token) => app.request(`/uploads${path}`, { method, headers: { Cookie: `ai_tutor_session=${token}`, "Content-Type": "application/json", "X-Requested-With": "ai-tutor" }, ...(method !== "GET" ? { body: JSON.stringify(body ?? {}) } : {}) });
  const create = () => request("", "POST", { studentId: "student", subject: "english", classification: "mistake", images: [image] });
  return { auth, ctx, request, create, close: () => { ctx.db.close(); auth.close(); } };
}

test("image fingerprints reject within-student duplicates but are released when unreferenced intake is deleted", async () => {
  const f = await setup();
  try {
    const created = await f.create(); assert.equal(created.status, 201); const upload = await created.json();
    assert.equal((await f.create()).status, 409);
    assert.equal((await f.request(`/${upload.id}`, "DELETE")).status, 200);
    assert.equal((await f.create()).status, 201);
  } finally { f.close(); }
});

test("snapshot freezes source content and conditional consumption archives immutable bytes", async () => {
  const f = await setup();
  try {
    const upload = await (await f.create()).json();
    const classified = await f.request(`/${upload.id}/classify`, "POST", { classification: "mistake", subject: "english" });
    assert.equal(classified.status, 200); const current = await classified.json();
    const captured = await f.request(`/${upload.id}/snapshots`, "POST", { revision: current.revision }); assert.equal(captured.status, 201);
    const snapshot = await captured.json();
    assert.equal((await f.request(`/${upload.id}/append`, "POST", { images: [image] })).status, 409);
    assert.equal((await f.request(`/${upload.id}`, "DELETE")).status, 409);
    assert.equal((await f.request(`/${upload.id}/snapshots/${snapshot.id}/consume`, "POST", { revision: "wrong" })).status, 409);
    assert.equal((await f.request(`/${upload.id}/snapshots/${snapshot.id}/consume`, "POST", { revision: current.revision })).status, 200);
    assert.equal((await f.request(`/${upload.id}`, "DELETE")).status, 200);
    const archived = await f.request(`/snapshots/${snapshot.id}`); assert.equal(archived.status, 200);
    assert.equal((await archived.json()).images[0].dataUrl, image);
    assert.equal((await f.create()).status, 409);
  } finally { f.close(); }
});

test("upload APIs reject unauthenticated access, spoofed MIME and unauthorized subject", async () => {
  const f = await setup();
  try {
    assert.equal((await f.request("?studentId=student", "GET", undefined, "invalid")).status, 401);
    const body = { studentId: "student", subject: "english", classification: "mistake", images: ["data:image/png;base64,aGVsbG8="] };
    assert.equal((await f.request("", "POST", body)).status, 400);
    assert.equal((await f.request("", "POST", { ...body, images: [image], subject: "math" })).status, 403);
    const outsider = await f.auth.register({ username: "outsider", displayName: "外人", password: "Valid-Password-123" });
    assert.equal((await f.request("?studentId=student", "GET", undefined, outsider.token)).status, 403);
  } finally { f.close(); }
});

test("student source handoff cannot cross classifications and rolls back with failed submission", async () => {
  const f = await setup();
  try {
    const issued = await f.auth.register({ username: "learner", displayName: "学生账户", password: "Valid-Password-123" });
    const actor = issued.session.user;
    f.ctx.db.prepare("INSERT INTO learning_student_accounts VALUES (?,?,?)").run("student", actor.id, 1);
    const created = await f.request("", "POST", { studentId: "student", subject: "english", classification: "homework", images: [image] }, issued.token);
    assert.equal(created.status, 201); const upload = await created.json();
    const service = new UploadService(f.ctx);
    assert.throws(() => service.snapshot(actor, upload.id, upload.revision, "mistake"), /分类/);
    assert.throws(() => f.ctx.transaction(() => {
      const source = service.snapshot(actor, upload.id, upload.revision, "homework");
      service.consume(actor, upload.id, source.id, upload.revision, "homework");
      throw new Error("submission rejected");
    }), /submission rejected/);
    assert.equal(service.get(actor, upload.id).status, "staged");
    assert.equal(f.ctx.db.prepare("SELECT count(*) AS n FROM learning_source_snapshots").get()!.n, 0);
    const source = service.snapshot(actor, upload.id, upload.revision, "homework");
    assert.equal(service.consume(actor, upload.id, source.id, upload.revision, "homework").consumedAt !== null, true);
    assert.equal(service.get(actor, upload.id).status, "completed");
  } finally { f.close(); }
});

test("linked staff cannot teach outside assigned subjects", async () => {
  const f = await setup();
  try {
    const issued = await f.auth.register({ username: "linkedstaff", displayName: "双身份", password: "Valid-Password-123" });
    f.ctx.db.prepare("INSERT INTO learning_student_accounts VALUES (?,?,?)").run("student",issued.session.user.id,0);
    f.ctx.db.prepare("INSERT INTO learning_staff VALUES (?,?,?)").run(issued.session.user.id,"teacher",'["math"]');
    f.ctx.db.prepare("INSERT INTO learning_staff_students VALUES (?,?)").run(issued.session.user.id,"student");
    const upload = await (await f.create()).json();
    const current = await (await f.request(`/${upload.id}/classify`,"POST",{classification:"mistake",subject:"english"})).json();
    const snapshot = await (await f.request(`/${upload.id}/snapshots`,"POST",{revision:current.revision})).json();
    assert.equal((await f.request(`/${upload.id}`,"GET",undefined,issued.token)).status,200);
    for (const [path,body] of [["reset",{}],["snapshots",{revision:current.revision}],[`snapshots/${snapshot.id}/consume`,{revision:current.revision}]] as const) {
      assert.equal((await f.request(`/${upload.id}/${path}`,"POST",body,issued.token)).status,403);
    }
  } finally { f.close(); }
});

test("generic consumption cannot complete a business-owned source", async () => {
  const f = await setup();
  try {
    const upload = await (await f.create()).json();
    const actor = (await f.auth.login({username:"admin",password:"Valid-Password-123"})).session.user;
    const service = new UploadService(f.ctx);
    const source = service.snapshot(actor,upload.id,upload.revision,"mistake");
    assert.equal((await f.request(`/${upload.id}/snapshots/${source.id}/consume`,"POST",{revision:upload.revision})).status,409);
    assert.equal(service.getSnapshot(actor,source.id).consumedAt,null);
    assert.equal((await f.request(`/${upload.id}`,"DELETE")).status,409);
    service.consume(actor,upload.id,source.id,upload.revision,"mistake");
    assert.equal(service.get(actor,upload.id).status,"completed");
  } finally { f.close(); }
});
