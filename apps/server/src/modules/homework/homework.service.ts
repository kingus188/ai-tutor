import { randomUUID } from "node:crypto";
import type {
  AuthUser,
  CreateHomework,
  Homework,
  HomeworkAnnotation,
  HomeworkCalendar,
  HomeworkDailySubmission,
  HomeworkImage,
  HomeworkLog,
  HomeworkSubmission,
  VocabularyHomeworkAssignment,
} from "@ai-tutor/shared";
import { AppError } from "../../http/errors";
import type { LearningContext } from "../learning/learning.context";
import { UploadService } from "../learning/uploads.service";

function invalid(code: string, message: string): never {
  throw new AppError(400, `HOMEWORK_${code}`, message);
}
function text(value: unknown, maximum = 2000): string {
  if (typeof value !== "string" && value != null)
    invalid("INVALID_REQUEST", "文字格式无效");
  const result = (value as string | undefined)?.trim() ?? "";
  if (result.length > maximum)
    invalid("INVALID_INSTRUCTIONS", `内容不能超过 ${maximum} 字符`);
  return result;
}
function date(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value
  )
    invalid("INVALID_DATE", "日期无效");
  return value;
}
function decimal(value: unknown, min: number, max: number): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < min ||
    value > max ||
    Math.abs(value * 100 - Math.round(value * 100)) > 1e-8
  )
    invalid("INVALID_GRADE_VALUE", "数值超出范围或超过两位小数");
  return value;
}
const addDays = (value: string, days: number) =>
  new Date(Date.parse(value) + days * 86400000).toISOString().slice(0, 10);
export function initializeHomework(ctx: LearningContext): void {
  ctx.db
    .exec(`CREATE TABLE IF NOT EXISTS learning_homework(id TEXT PRIMARY KEY,student_id TEXT NOT NULL REFERENCES learning_students(id) ON DELETE CASCADE,subject TEXT NOT NULL,type TEXT NOT NULL,status TEXT NOT NULL,plan_id TEXT,operation_id TEXT,batch_id TEXT NOT NULL,data TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS learning_homework_plan ON learning_homework(plan_id) WHERE plan_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS learning_homework_operation_student ON learning_homework(operation_id,student_id) WHERE operation_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS learning_homework_logs(id TEXT PRIMARY KEY,homework_id TEXT NOT NULL REFERENCES learning_homework(id) ON DELETE CASCADE,data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS learning_homework_daily(id TEXT PRIMARY KEY,homework_id TEXT NOT NULL REFERENCES learning_homework(id) ON DELETE CASCADE,sub_date TEXT NOT NULL,data TEXT NOT NULL,UNIQUE(homework_id,sub_date));`);
}
export class HomeworkService {
  private readonly uploads: UploadService;
  constructor(private readonly ctx: LearningContext) {
    this.uploads = new UploadService(ctx);
    initializeHomework(ctx);
  }
  private authorize(
    actor: AuthUser,
    studentId: string,
    subject: string,
    teach = false,
  ): void {
    this.ctx.requireStudent(actor, studentId, teach ? "teach" : "read");
    const student = this.ctx.db
      .prepare("SELECT subjects FROM learning_students WHERE id=?")
      .get(studentId);
    const subjects = JSON.parse(String(student?.subjects ?? "[]")) as string[];
    if (!subjects.some((x) => x.toLowerCase() === subject.toLowerCase()))
      throw new AppError(403, "SUBJECT_NOT_OPEN", "学生尚未开通此学科");
    const linked = this.ctx.db
      .prepare(
        "SELECT 1 FROM learning_student_accounts WHERE student_id=? AND user_id=?",
      )
      .get(studentId, actor.id);
    if (
      (teach || !linked) &&
      !actor.roles.some((x) => x.name === "administrator")
    ) {
      const staff = this.ctx.db
        .prepare("SELECT subjects FROM learning_staff WHERE user_id=?")
        .get(actor.id);
      if (
        !(JSON.parse(String(staff?.subjects ?? "[]")) as string[]).some(
          (x) => x.toLowerCase() === subject.toLowerCase(),
        )
      )
        throw new AppError(403, "SUBJECT_FORBIDDEN", "教职学科权限不足");
    }
  }
  private student(actor: AuthUser, task: Homework): void {
    this.authorize(actor, task.studentId, task.subject);
    if (
      !this.ctx.db
        .prepare(
          "SELECT 1 FROM learning_student_accounts WHERE student_id=? AND user_id=?",
        )
        .get(task.studentId, actor.id)
    )
      throw new AppError(403, "HOMEWORK_NOT_OWNER", "仅关联学生账户可提交作业");
  }
  private load(id: string): Homework {
    const row = this.ctx.db
      .prepare("SELECT data FROM learning_homework WHERE id=?")
      .get(id);
    if (!row) throw new AppError(404, "HOMEWORK_NOT_FOUND", "作业不存在");
    return JSON.parse(String(row.data)) as Homework;
  }
  private save(task: Homework): Homework {
    task.updatedAt = this.ctx.now();
    this.ctx.db
      .prepare(
        `INSERT INTO learning_homework(id,student_id,subject,type,status,plan_id,operation_id,batch_id,data) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET subject=excluded.subject,status=excluded.status,data=excluded.data`,
      )
      .run(
        task.id,
        task.studentId,
        task.subject,
        task.homeworkType,
        task.status,
        task.planId,
        task.operationId,
        task.batchId,
        JSON.stringify(task),
      );
    return task;
  }
  private log(
    task: Homework,
    actor: AuthUser,
    action: string,
    details: string,
  ): void {
    const item: HomeworkLog = {
      id: randomUUID(),
      action,
      actorId: actor.id,
      details,
      createdAt: this.ctx.now(),
    };
    this.ctx.db
      .prepare("INSERT INTO learning_homework_logs VALUES(?,?,?)")
      .run(item.id, task.id, JSON.stringify(item));
  }
  private snapshots(
    actor: AuthUser,
    studentId: string,
    subject: string,
    ids: string[] | undefined,
  ): HomeworkImage[] {
    if (!Array.isArray(ids ?? []) || (ids?.length ?? 0) > 9)
      invalid("INVALID_IMAGE_COUNT", "每次最多选择 9 个上传记录");
    const result: HomeworkImage[] = [];
    for (const id of new Set(ids ?? [])) {
      if (typeof id !== "string") invalid("INVALID_REQUEST", "上传记录无效");
      const row = this.ctx.db
        .prepare(
          "SELECT student_id,subject,classification,images,revision FROM learning_uploads WHERE id=?",
        )
        .get(id);
      if (
        !row ||
        row.student_id !== studentId ||
        String(row.subject).toLowerCase() !== subject.toLowerCase() ||
        row.classification !== "homework"
      )
        invalid("INVALID_IMAGE_PATH", "请选择此学生、此学科的作业图片");
      this.authorize(actor, studentId, subject);
      const snapshot = this.uploads.snapshot(
        actor,
        id,
        String(row.revision),
        "homework",
      );
      for (const image of snapshot.images)
        if (!result.some((x) => x.fingerprint === image.fingerprint))
          result.push({
            id: randomUUID(),
            dataUrl: image.dataUrl,
            fingerprint: image.fingerprint,
          });
      this.uploads.consume(
        actor,
        id,
        snapshot.id,
        snapshot.revision,
        "homework",
      );
    }
    if (result.length > 9)
      invalid("INVALID_IMAGE_COUNT", "单次图片不能超过 9 张");
    return result;
  }
  get(actor: AuthUser, id: string): Homework {
    const task = this.load(id);
    this.authorize(actor, task.studentId, task.subject);
    return task;
  }
  list(
    actor: AuthUser,
    studentId: string,
    filters: { subject?: string; status?: string; homeworkType?: string } = {},
  ): Homework[] {
    this.ctx.requireStudent(actor, studentId);
    return this.ctx.db
      .prepare(
        "SELECT data FROM learning_homework WHERE student_id=? ORDER BY rowid DESC",
      )
      .all(studentId)
      .map((x) => JSON.parse(String(x.data)) as Homework)
      .filter((x) => {
        if (
          (filters.subject && x.subject !== filters.subject) ||
          (filters.status && x.status !== filters.status) ||
          (filters.homeworkType && x.homeworkType !== filters.homeworkType)
        )
          return false;
        try {
          this.authorize(actor, x.studentId, x.subject);
          return true;
        } catch (error) {
          if (error instanceof AppError && error.status === 403) return false;
          throw error;
        }
      });
  }
  create(actor: AuthUser, input: CreateHomework): Homework[] {
    if (
      !Array.isArray(input.studentIds) ||
      !input.studentIds.length ||
      input.studentIds.length > 100
    )
      invalid("STUDENT_IDS_REQUIRED", "请选择 1–100 位学生");
    const students = [...new Set(input.studentIds)];
    const subject = text(input.subject, 80);
    if (!subject) invalid("INVALID_SUBJECT", "请选择学科");
    for (const studentId of students)
      this.authorize(actor, studentId, subject, true);
    const type = input.homeworkType ?? "Normal";
    if (type !== "Normal" && type !== "PeriodicCheckIn")
      invalid("INVALID_REQUEST", "作业类型无效");
    const grading = input.gradingType ?? "Points";
    if (!["Points", "Percentage", "CommentOnly"].includes(grading))
      invalid("INVALID_GRADING_TYPE", "批阅方式无效");
    const maxScore =
      type === "Normal" && grading === "Points"
        ? decimal(input.maxScore ?? 100, 0.01, 10000)
        : null;
    const startDate = type === "PeriodicCheckIn" ? date(input.startDate) : null;
    const periodDays =
      type === "PeriodicCheckIn" ? (input.periodDays ?? 0) : null;
    if (
      periodDays !== null &&
      (!Number.isInteger(periodDays) || periodDays < 1 || periodDays > 3660)
    )
      invalid("INVALID_PERIOD_DAYS", "打卡天数应在 1–3660 之间");
    if (input.deadline != null && !Number.isFinite(Date.parse(input.deadline)))
      invalid("INVALID_DATE", "截止时间无效");
    const title = text(input.title, 200),
      instructions = text(input.assignmentInstructions),
      batchId = randomUUID();
    return this.ctx.transaction(() =>
      students.map((studentId) => {
        const images = this.snapshots(
          actor,
          studentId,
          subject,
          input.uploadIds,
        );
        const task: Homework = {
          id: randomUUID(),
          studentId,
          teacherId: actor.id,
          subject,
          title,
          homeworkType: type,
          status: "Pending",
          assignmentInstructions: instructions,
          gradingType: type === "Normal" ? grading : null,
          maxScore,
          deadline: input.deadline ?? null,
          batchId,
          planId: null,
          operationId: null,
          startDate,
          periodDays,
          images: [],
          assignmentImages: images,
          submissionComments: "",
          submittedAt: null,
          gradeValue: null,
          reviewComments: "",
          reviewedBy: null,
          reviewedAt: null,
          createdAt: this.ctx.now(),
          updatedAt: this.ctx.now(),
          annotations: [],
        };
        this.save(task);
        this.log(task, actor, "Created", "作业已布置");
        return task;
      }),
    );
  }
  update(
    actor: AuthUser,
    id: string,
    input: {
      title?: string;
      assignmentInstructions?: string;
      deadline?: string | null;
      subject?: string;
    },
  ): Homework {
    const task = this.load(id);
    this.authorize(actor, task.studentId, task.subject, true);
    if (input.subject !== undefined) {
      this.authorize(actor, task.studentId, input.subject, true);
      if (
        input.subject !== task.subject &&
        (task.images.length ||
          task.assignmentImages.length ||
          task.homeworkType === "VocabularyPlan")
      )
        invalid("INVALID_SUBJECT", "已有图片或计划的作业不能更改学科");
      task.subject = input.subject;
    }
    if (input.title !== undefined) task.title = text(input.title, 200);
    if (input.assignmentInstructions !== undefined)
      task.assignmentInstructions = text(input.assignmentInstructions);
    if (input.deadline !== undefined) {
      if (
        input.deadline !== null &&
        !Number.isFinite(Date.parse(input.deadline))
      )
        invalid("INVALID_DATE", "截止时间无效");
      task.deadline = input.deadline;
    }
    return this.ctx.transaction(() => {
      this.save(task);
      this.log(task, actor, "Updated", "任务要求已更新");
      return task;
    });
  }
  delete(actor: AuthUser, id: string): void {
    const task = this.load(id);
    this.authorize(actor, task.studentId, task.subject, true);
    if (task.status !== "Pending" && task.homeworkType !== "VocabularyPlan")
      invalid("INVALID_STATUS", "只能删除尚未提交的作业");
    this.ctx.db.prepare("DELETE FROM learning_homework WHERE id=?").run(id);
  }
  submit(actor: AuthUser, id: string, input: HomeworkSubmission): Homework {
    const task = this.load(id);
    this.student(actor, task);
    if (task.homeworkType !== "Normal")
      invalid("NOT_NORMAL", "此类型不能提交普通作业");
    return this.ctx.transaction(() => {
      const images = this.snapshots(
          actor,
          task.studentId,
          task.subject,
          input.uploadIds,
        ),
        comments = text(input.comments);
      if (!images.length && !comments)
        invalid("IMAGE_OR_COMMENT_REQUIRED", "请提供图片或备注");
      for (const image of images)
        if (!task.images.some((x) => x.fingerprint === image.fingerprint))
          task.images.push(image);
      if (task.images.length > 30)
        invalid("INVALID_IMAGE_COUNT", "单份作业累计最多 30 张图片");
      if (comments) task.submissionComments = comments;
      task.submittedAt = this.ctx.now();
      if (task.status === "Pending") task.status = "Submitted";
      this.save(task);
      this.log(task, actor, "Submitted", "学生提交内容已更新");
      return task;
    });
  }
  review(
    actor: AuthUser,
    id: string,
    input: { gradeValue?: number | null; reviewComments?: string },
  ): Homework {
    const task = this.load(id);
    this.authorize(actor, task.studentId, task.subject, true);
    if (task.homeworkType !== "Normal")
      invalid("NOT_NORMAL", "此类型不支持批阅");
    if (task.status === "Pending") invalid("INVALID_STATUS", "请等待学生提交");
    const previous = task.gradeValue;
    if (task.gradingType === "CommentOnly") {
      if (input.gradeValue != null)
        invalid("GRADE_VALUE_NOT_ALLOWED", "仅评语不接受数值");
      task.gradeValue = null;
    } else
      task.gradeValue = decimal(
        input.gradeValue,
        0,
        task.gradingType === "Percentage" ? 100 : (task.maxScore ?? 100),
      );
    task.reviewComments = text(input.reviewComments);
    task.reviewedBy = actor.id;
    task.reviewedAt = this.ctx.now();
    task.status = "Reviewed";
    return this.ctx.transaction(() => {
      this.save(task);
      this.log(
        task,
        actor,
        "Reviewed",
        `Reviewer: ${actor.id}; Value: ${previous ?? "none"} -> ${task.gradeValue ?? "none"}; ${task.reviewComments}`,
      );
      return task;
    });
  }
  annotate(
    actor: AuthUser,
    id: string,
    input: {
      sourceImageId: string;
      documentJson: string;
      baseEditToken?: string | null;
    },
  ): HomeworkAnnotation {
    const task = this.load(id);
    this.authorize(actor, task.studentId, task.subject, true);
    if (task.homeworkType !== "Normal" || task.status === "Pending")
      invalid("INVALID_STATUS", "仅已提交普通作业可批注");
    if (!task.images.some((x) => x.id === input.sourceImageId))
      invalid("INVALID_IMAGE_PATH", "原图不属于此作业");
    let doc: unknown;
    try {
      doc = JSON.parse(input.documentJson);
    } catch {
      invalid("INVALID_ANNOTATION", "批注 JSON 无效");
    }
    if (
      typeof input.documentJson !== "string" ||
      input.documentJson.length > 1000000 ||
      !doc ||
      typeof doc !== "object" ||
      !("marks" in doc) ||
      !Array.isArray(doc.marks) ||
      doc.marks.length > 2000
    )
      invalid("INVALID_ANNOTATION", "批注必须包含 marks 数组，最多 2000 项");
    for (const mark of doc.marks) {
      if (
        !mark ||
        typeof mark !== "object" ||
        typeof mark.id !== "string" ||
        !mark.id ||
        typeof mark.batchId !== "string" ||
        !mark.batchId ||
        !["pen", "check", "text"].includes(mark.type)
      )
        invalid("INVALID_ANNOTATION", "批注元素缺少标识或类型");
      for (const field of ["x", "y", "scale"])
        if (
          mark[field] !== undefined &&
          (typeof mark[field] !== "number" || !Number.isFinite(mark[field]))
        )
          invalid("INVALID_ANNOTATION", "批注坐标或缩放无效");
      if (
        mark.text !== undefined &&
        (typeof mark.text !== "string" || mark.text.length > 2000)
      )
        invalid("INVALID_ANNOTATION", "批注文字过长");
      if (
        mark.points !== undefined &&
        (!Array.isArray(mark.points) ||
          mark.points.length > 10000 ||
          mark.points.some(
            (point: unknown) =>
              !point ||
              typeof point !== "object" ||
              !("x" in point) ||
              !("y" in point) ||
              typeof point.x !== "number" ||
              typeof point.y !== "number" ||
              !Number.isFinite(point.x) ||
              !Number.isFinite(point.y),
          ))
      )
        invalid("INVALID_ANNOTATION", "批注笔迹坐标无效");
    }
    if (new Set(doc.marks.map((mark) => mark.id)).size !== doc.marks.length)
      invalid("INVALID_ANNOTATION", "批注元素标识不能重复");
    return this.ctx.transaction(() => {
      const current = this.load(id),
        existing = current.annotations.find(
          (x) => x.sourceImageId === input.sourceImageId,
        );
      if ((existing?.editToken ?? null) !== (input.baseEditToken ?? null))
        throw new AppError(
          409,
          "HOMEWORK_ANNOTATION_CONFLICT",
          "批注已被更新，请重新加载后编辑",
        );
      const annotation: HomeworkAnnotation = {
        sourceImageId: input.sourceImageId,
        documentJson: input.documentJson,
        editToken: randomUUID(),
        updatedBy: actor.id,
        updatedAt: this.ctx.now(),
      };
      current.annotations = current.annotations.filter(
        (x) => x.sourceImageId !== input.sourceImageId,
      );
      current.annotations.push(annotation);
      this.save(current);
      return annotation;
    });
  }
  history(actor: AuthUser, id: string): HomeworkLog[] {
    this.get(actor, id);
    return this.ctx.db
      .prepare(
        "SELECT data FROM learning_homework_logs WHERE homework_id=? ORDER BY rowid",
      )
      .all(id)
      .map((x) => JSON.parse(String(x.data)) as HomeworkLog);
  }
  dailySubmit(
    actor: AuthUser,
    id: string,
    input: {
      uploadIds: string[];
      subDate: string;
      timezoneOffsetMinutes?: number;
    },
  ): HomeworkDailySubmission {
    const task = this.load(id);
    this.student(actor, task);
    if (task.homeworkType !== "PeriodicCheckIn")
      invalid("NOT_PERIODIC", "此任务不是周期打卡");
    const day = date(input.subDate),
      offset = input.timezoneOffsetMinutes ?? 0;
    if (!Number.isInteger(offset) || offset < -720 || offset > 840)
      invalid("INVALID_TIMEZONE", "时区偏移无效");
    if (
      day < task.startDate! ||
      day > addDays(task.startDate!, task.periodDays! - 1)
    )
      invalid("OUT_OF_RANGE", "不在打卡日期范围内");
    if (
      day !==
      new Date(this.ctx.now() + offset * 60000).toISOString().slice(0, 10)
    )
      invalid("NOT_TODAY", "只能提交本地今天的打卡");
    return this.ctx.transaction(() => {
      const images = this.snapshots(
        actor,
        task.studentId,
        task.subject,
        input.uploadIds,
      );
      if (!images.length)
        invalid("IMAGE_OR_COMMENT_REQUIRED", "打卡需要 1–9 张图片");
      const existing = this.ctx.db
        .prepare(
          "SELECT data FROM learning_homework_daily WHERE homework_id=? AND sub_date=?",
        )
        .get(id, day);
      const previous = existing
        ? (JSON.parse(String(existing.data)) as HomeworkDailySubmission)
        : null;
      const row: HomeworkDailySubmission = {
        id: previous?.id ?? randomUUID(),
        homeworkId: id,
        studentId: task.studentId,
        subDate: day,
        images,
        submittedAt: this.ctx.now(),
      };
      this.ctx.db
        .prepare(
          "INSERT INTO learning_homework_daily VALUES(?,?,?,?) ON CONFLICT(homework_id,sub_date) DO UPDATE SET data=excluded.data",
        )
        .run(row.id, id, day, JSON.stringify(row));
      if (task.status === "Pending") task.status = "Submitted";
      this.save(task);
      this.log(task, actor, "DailySubmitted", day);
      return row;
    });
  }
  calendar(actor: AuthUser, id: string): HomeworkCalendar {
    const task = this.get(actor, id);
    if (task.homeworkType !== "PeriodicCheckIn")
      invalid("NOT_PERIODIC", "此任务不是周期打卡");
    const rows = this.ctx.db
      .prepare(
        "SELECT data FROM learning_homework_daily WHERE homework_id=? ORDER BY sub_date",
      )
      .all(id)
      .map((x) => JSON.parse(String(x.data)) as HomeworkDailySubmission);
    const days = Array.from({ length: task.periodDays! }, (_, i) => {
      const day = addDays(task.startDate!, i),
        submission = rows.find((x) => x.subDate === day) ?? null;
      return {
        date: day,
        status: submission ? ("submitted" as const) : ("absent" as const),
        submission,
      };
    });
    return {
      requiredDays: task.periodDays!,
      actualDays: rows.length,
      completionRate:
        Math.round((rows.length / task.periodDays!) * 10000) / 10000,
      windowStart: task.startDate!,
      windowEnd: addDays(task.startDate!, task.periodDays! - 1),
      days,
    };
  }
  progress(
    actor: AuthUser,
    id: string,
  ): {
    homeworkId: string;
    studentId: string;
    actualDays: number;
    requiredDays: number;
    completionRate: number;
  }[] {
    const task = this.load(id);
    this.authorize(actor, task.studentId, task.subject, true);
    if (task.homeworkType !== "PeriodicCheckIn")
      invalid("NOT_PERIODIC", "此任务不是周期打卡");
    const rows = this.ctx.db
      .prepare("SELECT data FROM learning_homework WHERE batch_id=?")
      .all(task.batchId)
      .map((x) => JSON.parse(String(x.data)) as Homework);
    return rows
      .filter((x) => {
        try {
          this.authorize(actor, x.studentId, x.subject, true);
          return true;
        } catch {
          return false;
        }
      })
      .map((x) => {
        const c = this.calendar(actor, x.id);
        return {
          homeworkId: x.id,
          studentId: x.studentId,
          actualDays: c.actualDays,
          requiredDays: c.requiredDays,
          completionRate: c.completionRate,
        };
      });
  }
  assignPlans(
    actor: AuthUser,
    input: VocabularyHomeworkAssignment,
  ): Homework[] {
    if (
      !input.operationId ||
      typeof input.operationId !== "string" ||
      !Array.isArray(input.items) ||
      !input.items.length ||
      input.items.length > 100
    )
      invalid("INVALID_REQUEST", "需要操作标识及 1–100 个计划");
    const items = [
      ...new Map(
        input.items.map((x) => [`${x.studentId}:${x.planId}`, x]),
      ).values(),
    ];
    if (
      new Set(items.map((x) => x.studentId)).size !== items.length ||
      new Set(items.map((x) => x.planId)).size !== items.length
    )
      invalid("INVALID_REQUEST", "同一批次学生和计划不能重复");
    for (const item of items)
      this.authorize(actor, item.studentId, "english", true);
    const title = text(input.title, 200),
      instructions = text(input.assignmentInstructions);
    return this.ctx.transaction(() => {
      const prior = this.ctx.db
        .prepare("SELECT data FROM learning_homework WHERE operation_id=?")
        .all(input.operationId)
        .map((x) => JSON.parse(String(x.data)) as Homework);
      if (prior.length) {
        if (
          prior.length !== items.length ||
          prior.some(
            (x) =>
              x.title !== title ||
              x.assignmentInstructions !== instructions ||
              !items.some(
                (y) => y.studentId === x.studentId && y.planId === x.planId,
              ),
          )
        )
          throw new AppError(
            409,
            "HOMEWORK_OPERATION_CONFLICT",
            "操作标识已用于其他请求",
          );
        return prior;
      }
      for (const item of items) {
        const plan = this.ctx.db
          .prepare(
            "SELECT student_id,controller,status FROM learning_vocabulary_plans WHERE id=?",
          )
          .get(item.planId);
        if (
          !plan ||
          plan.student_id !== item.studentId ||
          plan.controller !== "teacher" ||
          plan.status !== "active"
        )
          invalid("INVALID_PLAN", "需要属于该学生的有效教师计划");
        if (
          this.ctx.db
            .prepare("SELECT 1 FROM learning_homework WHERE plan_id=?")
            .get(item.planId)
        )
          throw new AppError(
            409,
            "HOMEWORK_PLAN_ALREADY_ASSIGNED",
            "计划已被布置",
          );
      }
      const batchId = randomUUID();
      return items.map((item) => {
        const task: Homework = {
          id: randomUUID(),
          studentId: item.studentId,
          teacherId: actor.id,
          subject: "english",
          title,
          homeworkType: "VocabularyPlan",
          status: "Pending",
          assignmentInstructions: instructions,
          gradingType: null,
          maxScore: null,
          deadline: null,
          batchId,
          planId: item.planId,
          operationId: input.operationId,
          startDate: null,
          periodDays: null,
          images: [],
          assignmentImages: [],
          submissionComments: "",
          submittedAt: null,
          gradeValue: null,
          reviewComments: "",
          reviewedBy: null,
          reviewedAt: null,
          createdAt: this.ctx.now(),
          updatedAt: this.ctx.now(),
          annotations: [],
        };
        this.save(task);
        this.log(task, actor, "Created", `Vocabulary plan: ${item.planId}`);
        return task;
      });
    });
  }
  byPlans(actor: AuthUser, ids: string[]): Homework[] {
    if (!ids.length || ids.length > 100)
      invalid("INVALID_REQUEST", "每次查询 1–100 个计划");
    return ids.flatMap((id) => {
      const row = this.ctx.db
        .prepare("SELECT data FROM learning_homework WHERE plan_id=?")
        .get(id);
      if (!row) return [];
      const task = JSON.parse(String(row.data)) as Homework;
      this.authorize(actor, task.studentId, task.subject);
      return [task];
    });
  }
}
