import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { MockLanguageModelV4 } from "ai/test";
import { wrapLanguageModel } from "ai";
import type { AuthUser } from "@ai-tutor/shared";
import { createAuthService } from "../src/modules/auth/auth.service";
import { createLearningContext } from "../src/modules/learning/learning.context";
import { createMistakeRoutes } from "../src/modules/mistakes/mistakes.routes";
import { handleError } from "../src/http/errors";
import { llmUsageLimit } from "../src/infra/llm/usage-limit";
import { initializeUploads, UploadService } from "../src/modules/learning/uploads.service";

function setup(output = '[{"imageIndices":[0],"rootCause":"移项时忘记改变符号","question":"x+1=2","answer":"x=1","knowledgePoints":["一元一次方程"]}]', dailyCalls?: number) {
  const auth = createAuthService({ databasePath: ":memory:", jwtSecret: "x".repeat(40), adminUsername: "admin", adminPassword: "Admin-password-123!" });
  const context = createLearningContext({ databasePath: ":memory:", auth });
  initializeUploads(context);
  context.db.exec(`INSERT INTO learning_students VALUES ('s','小明','7','["math"]',1); INSERT INTO learning_staff VALUES ('teacher','teacher','["math"]'); INSERT INTO learning_staff_students VALUES ('teacher','s');`);
  const image = { id: "image", dataUrl: "data:image/png;base64,iVBORw0KGgo=", fingerprint: "immutable" };
  context.db.prepare("INSERT INTO learning_uploads (id,student_id,subject,classification,status,images,created_at,revision) VALUES ('u','s','math','mistake','staged',?,1,'revision-1')").run(JSON.stringify([image]));
  let actor = { id: "teacher", roles: [] } as unknown as AuthUser;
  context.actor = () => actor;
  const model = new MockLanguageModelV4({ doGenerate: async () => ({ content: [{type: "text", text: output}], finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: {total:1,noCache:1,cacheRead:undefined,cacheWrite:undefined},outputTokens:{total:1,text:1,reasoning:undefined}}, warnings: [] }) });
  const guardedModel = dailyCalls === undefined ? model : wrapLanguageModel({ model, middleware: llmUsageLimit({ db: context.db, dailyCalls, maxOutputTokens: 4096 }) });
  const app = new Hono().onError(handleError).route("/mistakes", createMistakeRoutes(context, {model: guardedModel}));
  const request = (path: string, body?: unknown, method = "POST") => app.request(`/mistakes${path}`, { method, headers: { "Content-Type": "application/json", "X-Requested-With": "ai-tutor" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { app, request, context, model, image, actor: (id: string) => { actor = { id, roles: [] } as unknown as AuthUser; }, close: () => {context.db.close();auth.close();} };
}

test("daily quota blocks mistake analysis and reanalysis without changing existing records", async () => {
  const f = setup(undefined, 1);
  try {
    const [item] = await (await f.request("/submit", { uploadId: "u" })).json();
    const reanalysis = await f.request(`/${item.id}/reanalyze`, {});
    assert.equal(reanalysis.status, 429);
    assert.equal((await reanalysis.json()).error.code, "LLM_DAILY_LIMIT");
    assert.equal(f.context.db.prepare("SELECT root_cause FROM learning_mistakes WHERE id=?").get(item.id)!.root_cause, item.rootCause);
    f.context.db.prepare("INSERT INTO learning_uploads (id,student_id,subject,classification,status,images,created_at,revision) VALUES ('u2','s','math','mistake','staged',?,1,'revision-2')").run(JSON.stringify([f.image]));
    const submission = await f.request("/submit", { uploadId: "u2" });
    assert.equal(submission.status, 429);
    assert.equal((await submission.json()).error.code, "LLM_DAILY_LIMIT");
    assert.equal(f.context.db.prepare("SELECT status FROM learning_uploads WHERE id='u2'").get()!.status, "staged");
    assert.equal(f.context.db.prepare("SELECT count(*) AS n FROM learning_mistakes").get()!.n, 1);
    assert.equal(f.context.db.prepare("SELECT count(*) AS n FROM learning_mistake_analyses").get()!.n, 0);
    assert.equal(f.model.doGenerateCalls.length, 1);
  } finally { f.close(); }
});

test("mistake upload is analyzed once, review gates practice and completion, snapshots survive source edits", async () => {
  const f = setup();
  try {
    const submitted = await f.request("/submit", { uploadId: "u" });
    assert.equal(submitted.status, 201);
    const [item] = await submitted.json();
    assert.equal((await f.request(`/${item.id}/practices`, { isCorrect: true })).status, 409);
    assert.equal((await f.request("/uploads/u/complete", {})).status, 409);
    assert.equal((await f.request("/submit", {uploadId:"u"})).status, 409);
    assert.equal((await f.request(`/${item.id}/review`, {status:"confirmed",rootCause:"移项变号"})).status, 200);
    assert.equal((await f.request(`/${item.id}/review`, {status:"confirmed"})).status, 409);
    assert.equal((await f.request("/uploads/u/complete", {})).status, 200);
    assert.equal((await f.request(`/${item.id}/practices`, {isCorrect:true,notes:"独立完成"})).status, 201);
    f.context.db.prepare("UPDATE learning_uploads SET images='[]' WHERE id='u'").run();
    const detail = await (await f.request(`/${item.id}`, undefined, "GET")).json();
    assert.deepEqual(detail.images, [f.image]);
    assert.equal(detail.practices.length, 1);
    assert.ok(detail.logs.some((log: {action:string}) => log.action === "confirmed"));
  } finally {f.close();}
});

test("invalid vision group coverage never materializes partial items and records failure", async () => {
  const f = setup('[{"imageIndices":[8],"rootCause":"无效"}]');
  try {
    assert.equal((await f.request("/submit", {uploadId:"u"})).status, 502);
    assert.equal(f.context.db.prepare("SELECT count(*) AS n FROM learning_mistakes").get()!.n, 0);
    assert.equal(f.context.db.prepare("SELECT status FROM learning_uploads WHERE id='u'").get()!.status, "staged");
    assert.equal(f.context.db.prepare("SELECT action FROM learning_mistake_logs ORDER BY rowid DESC").get()!.action, "analysis_failed");
    const uploads = new UploadService(f.context), actor = {id:"teacher",roles:[]} as unknown as AuthUser;
    const source = f.context.db.prepare("SELECT id FROM learning_source_snapshots WHERE upload_id='u'").get()!;
    assert.equal(uploads.getSnapshot(actor,String(source.id)).images[0]!.dataUrl,f.image.dataUrl);
    assert.throws(()=>uploads.consume(actor,"u",String(source.id),"revision-1","mistake"),/来源/);
    uploads.remove(actor,"u");
    assert.equal(uploads.getSnapshot(actor,String(source.id)).images[0]!.dataUrl,f.image.dataUrl);
  } finally {f.close();}
});

test("subject and student ownership checks protect detail, edits, review and practice", async () => {
  const f = setup();
  try {
    const [item] = await (await f.request("/submit", {uploadId:"u"})).json();
    f.context.db.prepare("UPDATE learning_staff SET subjects='[\"英语\"]' WHERE user_id='teacher'").run();
    assert.equal((await f.request(`/${item.id}`, undefined,"GET")).status, 403);
    assert.equal((await f.request(`/${item.id}`, {rootCause:"changed"}, "PATCH")).status, 403);
    f.actor("outsider");
    assert.equal((await f.request(`/${item.id}/review`, {status:"confirmed"})).status, 403);
    assert.equal((await f.request(`/${item.id}/practices`, {isCorrect:true})).status, 403);
  } finally {f.close();}
});

test("rejection preserves source and history and prevents practicing returned mistakes", async () => {
  const f = setup();
  try {
    const [item] = await (await f.request("/submit", {uploadId:"u"})).json();
    assert.equal((await f.request(`/${item.id}/review`, {status:"rejected",rootCause:"图片不清晰，请重拍"})).status,200);
    assert.equal(f.context.db.prepare("SELECT status FROM learning_uploads WHERE id='u'").get()!.status,"returned");
    assert.equal((await f.request(`/${item.id}/practices`, {isCorrect:true})).status,409);
    assert.equal((await f.request(`/${item.id}`,undefined,"GET")).status,200);
  } finally {f.close();}
});

test("returned upload can reuse originals under a new revision without overwriting archived mistakes", async () => {
  const f=setup();
  try {
    const [first]=await(await f.request("/submit",{uploadId:"u"})).json();
    assert.equal((await f.request(`/${first.id}/review`,{status:"rejected",rootCause:"重新确认原图"})).status,200);
    assert.notEqual(f.context.db.prepare("SELECT consumed_at FROM learning_source_snapshots").get()!.consumed_at,null);
    const service=new UploadService(f.context);
    const returned=service.classify({id:"teacher",roles:[]} as unknown as AuthUser,"u",{classification:"mistake",subject:"math"});
    assert.notEqual(returned.revision,"revision-1");
    assert.equal((await f.request("/submit",{uploadId:"u"})).status,201);
    assert.equal(f.context.db.prepare("SELECT count(*) AS n FROM learning_source_snapshots").get()!.n,2);
    const history=await(await f.request(`/${first.id}`,undefined,"GET")).json();
    assert.equal(history.status,"rejected");assert.deepEqual(history.images,[f.image]);
  }finally{f.close();}
});

test("linked students may submit and practice but not edit or review",async()=>{
  const f=setup();
  try{
    f.context.db.prepare("INSERT INTO learning_student_accounts VALUES ('s','student',1)").run();f.actor("student");
    const response=await f.request("/submit",{uploadId:"u"});assert.equal(response.status,201);const [entry]=await response.json();
    assert.equal((await f.request(`/${entry.id}`,{rootCause:"x"},"PATCH")).status,403);
    assert.equal((await f.request(`/${entry.id}/review`,{status:"confirmed"})).status,403);
    f.actor("teacher");assert.equal((await f.request(`/${entry.id}/review`,{status:"confirmed"})).status,200);
    f.actor("student");assert.equal((await f.request(`/${entry.id}/practices`,{isCorrect:false,notes:"再次练习"})).status,201);
  }finally{f.close();}
});

test("revision-scoped recovery excludes historical analyses after reclassification or image replacement", async (t) => {
  for (const change of ["subject", "image", "same-image-new-revision"] as const) {
    await t.test(change, async () => {
      const f = setup();
      try {
        f.context.db.prepare("UPDATE learning_students SET subjects=? WHERE id='s'").run('["math","english"]');
        f.context.db.prepare("UPDATE learning_staff SET subjects=? WHERE user_id='teacher'").run('["math","english"]');
        const [old] = await (await f.request("/submit", { uploadId: "u" })).json();
        assert.equal((await f.request(`/${old.id}/review`, { status: "rejected", rootCause: "重新拍照或选择科目" })).status, 200);
        const service = new UploadService(f.context), actor = { id: "teacher", roles: [] } as unknown as AuthUser;
        const current = change === "image"
          ? service.replaceImage(actor, "u", "image", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
          : service.classify(actor, "u", { classification: "mistake", subject: change === "subject" ? "english" : "math" });
        const path = `/uploads/u?revision=${encodeURIComponent(current.revision)}`;
        const before = await f.request(path, undefined, "GET");
        assert.equal(before.status, 200);
        assert.deepEqual(await before.json(), [], "old upload history is not completion of the current revision");
        assert.equal((await f.request("/submit", { uploadId: "u", revision: current.revision })).status, 201);
        const recovered = await (await f.request(path, undefined, "GET")).json();
        assert.equal(recovered.length, 1);
        assert.notEqual(recovered[0].id, old.id);
        assert.equal(recovered[0].subject, current.subject);
        assert.deepEqual(recovered[0].images, current.images);
        assert.equal(f.model.doGenerateCalls.length, 2);
        assert.equal((await (await f.request("/uploads/u", undefined, "GET")).json()).length, 2, "unscoped history remains available");
        assert.equal((await f.request("/uploads/u?revision=revision-1", undefined, "GET")).status, 409, "stale recovery cannot read a different current revision");
      } finally { f.close(); }
    });
  }
});

test("a stale expected upload revision cannot analyze modified content", async () => {
  const f = setup();
  try {
    const response = await f.request("/submit", { uploadId: "u", revision: "stale-revision" });
    assert.equal(response.status, 409);
    assert.equal(f.model.doGenerateCalls.length, 0);
    assert.equal(f.context.db.prepare("SELECT status FROM learning_uploads WHERE id='u'").get()!.status, "staged");
  } finally { f.close(); }
});

test("optimistic edits reject stale versions and overlapping image allocation",async()=>{
  const f=setup();
  try{
    const [entry]=await(await f.request("/submit",{uploadId:"u"})).json();
    assert.equal((await f.request(`/${entry.id}`,{version:entry.version,rootCause:"已订正"},"PATCH")).status,200);
    assert.equal((await f.request(`/${entry.id}`,{version:entry.version,rootCause:"旧版本"},"PATCH")).status,409);
    assert.equal((await f.request("",{uploadId:"u",rootCause:"重复图片",regions:[{imageId:"image"}]})).status,409);
  }finally{f.close();}
});
