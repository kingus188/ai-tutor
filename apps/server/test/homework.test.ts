import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { AuthUser } from "@ai-tutor/shared";
import type { LearningContext } from "../src/modules/learning/learning.context";
import { HomeworkService } from "../src/modules/homework/homework.service";
import { Hono } from "hono";
import { createHomeworkRoutes } from "../src/modules/homework/homework.routes";
import { AppError, handleError } from "../src/http/errors";

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(`PRAGMA foreign_keys=ON; CREATE TABLE learning_students(id TEXT PRIMARY KEY,subjects TEXT); CREATE TABLE learning_staff(user_id TEXT,subjects TEXT); CREATE TABLE learning_student_accounts(student_id TEXT,user_id TEXT); INSERT INTO learning_students VALUES('s','["english"]'); INSERT INTO learning_staff VALUES('teacher','["english"]'); INSERT INTO learning_student_accounts VALUES('s','student');`);
  let time = Date.parse("2026-10-20T00:30:00Z");
  // Track depth like LearningContext: DatabaseSync.isTransaction needs Node 22.16+, below our 22.13 minimum.
  let savepoint=0,depth=0;
  const ctx = { db, now: () => time, requireStudent: (_actor: AuthUser, id: string) => { if (id !== 's') throw new Error('forbidden'); }, transaction: <T>(fn: () => T) => {
    const nested=depth>0,name=`test_${++savepoint}`;
    db.exec(nested?`SAVEPOINT ${name}`:'BEGIN IMMEDIATE');
    depth++;
    try { const result=fn();db.exec(nested?`RELEASE ${name}`:'COMMIT');return result; }
    catch(error){db.exec(nested?`ROLLBACK TO ${name}`:'ROLLBACK');if(nested)db.exec(`RELEASE ${name}`);throw error;}
    finally { depth--; }
  } } as LearningContext;
  const teacher = { id: 'teacher', roles: [] } as unknown as AuthUser;
  const student = { id: 'student', roles: [] } as unknown as AuthUser;
  const service = new HomeworkService(ctx);
  db.prepare('INSERT INTO learning_uploads(id,student_id,subject,classification,status,images,created_at,revision) VALUES(?,?,?,?,?,?,?,?)').run('upload','s','english','homework','staged',JSON.stringify([{id:'image',dataUrl:'data:image/png;base64,aGVsbG8=',fingerprint:'hash'}]),time,'revision');
  return { db, ctx, service, teacher, student, advance: () => { time += 86400000; } };
}

test('reviewed homework accepts appended snapshots without losing review; source deletion is safe', () => {
  const { db, service, teacher, student } = fixture();
  const task = service.create(teacher, { studentIds:['s'],subject:'english',title:'Practice',gradingType:'Points',maxScore:20 })[0]!;
  service.submit(student,task.id,{uploadIds:['upload'],comments:'First'});
  service.review(teacher,task.id,{gradeValue:18.25,reviewComments:'Good'});
  db.prepare('DELETE FROM learning_uploads').run();
  const result = service.submit(student,task.id,{comments:'More work'});
  assert.equal(result.status,'Reviewed'); assert.equal(result.gradeValue,18.25); assert.equal(result.images[0]?.fingerprint,'hash');
  assert.throws(() => service.review(teacher,task.id,{gradeValue:20.001}));
  assert.throws(() => service.delete(teacher,task.id));
  db.close();
});

test('annotations replace only current document and stale tokens cannot overwrite it', () => {
  const { db,service,teacher,student } = fixture();
  const task=service.create(teacher,{studentIds:['s'],subject:'english'})[0]!;
  const submitted=service.submit(student,task.id,{uploadIds:['upload']});
  const first=service.annotate(teacher,task.id,{sourceImageId:submitted.images[0]!.id,documentJson:'{"marks":[]}'});
  const documentJson='{"marks":[{"id":"m","batchId":"b","type":"text","text":"Keep"}]}';
  const second=service.annotate(teacher,task.id,{sourceImageId:first.sourceImageId,documentJson,baseEditToken:first.editToken});
  assert.notEqual(first.editToken,second.editToken);
  assert.throws(()=>service.annotate(teacher,task.id,{sourceImageId:first.sourceImageId,documentJson:'{"marks":[]}',baseEditToken:first.editToken}));
  assert.equal(service.get(teacher,task.id).annotations.length,1);
  assert.equal(service.get(student,task.id).annotations[0]?.documentJson,documentJson);
  db.close();
});

test('checkins enforce local today and overwrite same day without changing historical days', () => {
  const { db,service,teacher,student,advance }=fixture();
  const task=service.create(teacher,{studentIds:['s'],subject:'english',homeworkType:'PeriodicCheckIn',startDate:'2026-10-19',periodDays:3})[0]!;
  assert.throws(()=>service.dailySubmit(student,task.id,{uploadIds:['upload'],subDate:'2026-10-19',timezoneOffsetMinutes:0}));
  const first=service.dailySubmit(student,task.id,{uploadIds:['upload'],subDate:'2026-10-20',timezoneOffsetMinutes:0});
  const second=service.dailySubmit(student,task.id,{uploadIds:['upload'],subDate:'2026-10-20',timezoneOffsetMinutes:0});
  assert.equal(first.id,second.id);
  advance(); service.dailySubmit(student,task.id,{uploadIds:['upload'],subDate:'2026-10-21',timezoneOffsetMinutes:0});
  assert.equal(service.calendar(student,task.id).actualDays,2);
  assert.equal(service.calendar(student,task.id).days[0]?.status,'absent');
  assert.throws(()=>service.review(teacher,task.id,{gradeValue:10}));
  assert.throws(()=>service.submit(teacher,task.id,{comments:'not student'}));
  db.close();
});

test('vocabulary assignment replay is stable, foreign ownership and changed payload conflict', () => {
  const { db,service,teacher }=fixture();
  db.exec(`CREATE TABLE learning_vocabulary_plans(id TEXT PRIMARY KEY,student_id TEXT,controller TEXT,status TEXT); INSERT INTO learning_vocabulary_plans VALUES('plan','s','teacher','active'),('foreign-plan','other','teacher','active');`);
  const body={operationId:'operation',title:'Words',items:[{studentId:'s',planId:'plan'}]};
  assert.throws(()=>service.assignPlans(teacher,{...body,operationId:'foreign',items:[{studentId:'s',planId:'foreign-plan'}]}));
  const first=service.assignPlans(teacher,body);
  assert.deepEqual(service.assignPlans(teacher,body).map(x=>x.id),first.map(x=>x.id));
  assert.throws(()=>service.assignPlans(teacher,{...body,title:'Changed'}));
  assert.throws(()=>service.assignPlans(teacher,{...body,operationId:'other'}));
  service.delete(teacher,first[0]!.id);
  assert.equal(service.byPlans(teacher,['plan']).length,0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM learning_vocabulary_plans WHERE id='plan'").get()?.n,1);
  db.close();
});

test('teacher mutations reject linked students and foreign subject uploads without partial writes', () => {
  const { db,service,teacher,student }=fixture();
  assert.throws(()=>service.create(student,{studentIds:['s'],subject:'english'}));
  const task=service.create(teacher,{studentIds:['s'],subject:'english'})[0]!;
  db.prepare("UPDATE learning_uploads SET subject='math' WHERE id='upload'").run();
  assert.throws(()=>service.submit(student,task.id,{uploadIds:['upload']}));
  assert.equal(service.get(student,task.id).status,'Pending');
  assert.equal(db.prepare('SELECT count(*) AS n FROM learning_source_snapshots').get()?.n,0);
  db.close();
});

test('HTTP homework boundary enforces sessions, CSRF and request shape', async () => {
  const {db,ctx,teacher}=fixture();
  ctx.actor=()=>teacher;
  const app=new Hono();app.onError(handleError);app.route('/homework',createHomeworkRoutes(ctx));
  const csrf=await app.request('/homework',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  assert.equal(csrf.status,403);
  const invalid=await app.request('/homework',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'ai-tutor'},body:'{"studentIds":[],"subject":"english"}'});
  assert.equal(invalid.status,400);
  ctx.actor=()=>{throw new AppError(401,'AUTH_REQUIRED','请登录');};
  assert.equal((await app.request('/homework?studentId=s')).status,401);
  assert.equal(db.prepare('SELECT count(*) AS n FROM learning_homework').get()?.n,0);
  db.close();
});

test('oversized image sets rollback source consumption and task state', () => {
  const {db,service,teacher,student}=fixture();
  const task=service.create(teacher,{studentIds:['s'],subject:'english'})[0]!;
  const images=Array.from({length:10},(_,index)=>({id:`image-${index}`,fingerprint:`hash-${index}`,dataUrl:'data:image/png;base64,aGVsbG8='}));
  db.prepare('UPDATE learning_uploads SET images=?').run(JSON.stringify(images));
  assert.throws(()=>service.submit(student,task.id,{uploadIds:['upload']}));
  assert.equal(service.get(student,task.id).status,'Pending');
  assert.equal(db.prepare('SELECT status FROM learning_uploads').get()?.status,'staged');
  assert.equal(db.prepare('SELECT count(*) AS n FROM learning_source_snapshots').get()?.n,0);
  db.close();
});

test('grading schemes retain their numeric contract across repeated reviews', () => {
  const {db,service,teacher,student}=fixture();
  const comment=service.create(teacher,{studentIds:['s'],subject:'english',gradingType:'CommentOnly'})[0]!;
  service.submit(student,comment.id,{comments:'Done'});
  assert.throws(()=>service.review(teacher,comment.id,{gradeValue:1,reviewComments:'No numeric grade'}));
  assert.equal(service.review(teacher,comment.id,{reviewComments:'Complete'}).gradeValue,null);
  const percentage=service.create(teacher,{studentIds:['s'],subject:'english',gradingType:'Percentage'})[0]!;
  service.submit(student,percentage.id,{comments:'Done'});
  assert.equal(service.review(teacher,percentage.id,{gradeValue:0}).gradeValue,0);
  assert.equal(service.review(teacher,percentage.id,{gradeValue:100}).gradeValue,100);
  assert.throws(()=>service.review(teacher,percentage.id,{gradeValue:100.01}));
  assert.equal(service.get(student,percentage.id).gradeValue,100);
  db.close();
});
