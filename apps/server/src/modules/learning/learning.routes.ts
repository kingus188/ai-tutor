import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { z } from "zod";
import {
  LEARNING_SUBJECTS,
  type AuthUser,
  type LearningStudent,
  type LearningStaff,
  type LearningSubjectGrant,
} from "@ai-tutor/shared";
import { AppError, parseJsonBody } from "../../http/errors";
import type { LearningContext } from "./learning.context";
import { learningRouter } from "./learning.router";

const id = z.string().min(1).max(100);
const ids = z
  .array(id)
  .max(100)
  .refine((items) => new Set(items).size === items.length, "不能重复");
const subjects = z
  .array(z.enum(LEARNING_SUBJECTS))
  .max(9)
  .refine((items) => new Set(items).size === items.length, "学科不能重复");
const profile = z
  .object({
    name: z.string().trim().min(1).max(100),
    grade: z.string().trim().min(1).max(50),
    subjects,
    accountIds: ids.min(1),
  })
  .strict();
const staffInput = z
  .object({
    userId: id,
    kind: z.enum(["teacher", "assistant"]),
    subjects: subjects.refine((s) => s.length > 0),
    studentIds: ids,
  })
  .strict();
const empty = z.object({}).strict();
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (d) =>
      Number.isFinite(Date.parse(d)) &&
      new Date(d).toISOString().slice(0, 10) === d,
    "日期无效",
  );
const grantsInput = z
  .object({
    subjects: z
      .array(
        z
          .object({
            subject: z.enum(LEARNING_SUBJECTS),
            startDate: date,
            endDate: date.nullable().default(null),
          })
          .strict()
          .refine(
            (s) => !s.endDate || s.endDate >= s.startDate,
            "结束日期不能早于开始日期",
          ),
      )
      .max(9)
      .refine(
        (s) => new Set(s.map((g) => g.subject)).size === s.length,
        "学科不能重复",
      ),
  })
  .strict();

export function createLearningRoutes(ctx: LearningContext): Hono {
  const router = learningRouter(ctx);
  const admin = (actor: AuthUser) => ctx.requireAdmin(actor);
  const student = (studentId: string): LearningStudent => {
    const row = ctx.db
      .prepare("SELECT * FROM learning_students WHERE id=?")
      .get(studentId);
    if (!row) throw new AppError(404, "STUDENT_NOT_FOUND", "学生不存在");
    return {
      id: String(row.id),
      name: String(row.name),
      grade: String(row.grade),
      subjects: JSON.parse(String(row.subjects)),
      createdAt: new Date(Number(row.created_at)).toISOString(),
      accounts: ctx.db
        .prepare(
          "SELECT user_id,is_default FROM learning_student_accounts WHERE student_id=? ORDER BY user_id",
        )
        .all(studentId)
        .map((a) => ({ userId: String(a.user_id), isDefault: !!a.is_default })),
    };
  };
  const staff = (userId: string): LearningStaff => {
    const row = ctx.db
      .prepare("SELECT * FROM learning_staff WHERE user_id=?")
      .get(userId);
    if (!row) throw new AppError(404, "STAFF_NOT_FOUND", "教职人员不存在");
    return {
      userId,
      kind: row.kind as LearningStaff["kind"],
      subjects: JSON.parse(String(row.subjects)),
      studentIds: ctx.db
        .prepare(
          "SELECT student_id FROM learning_staff_students WHERE staff_id=? ORDER BY student_id",
        )
        .all(userId)
        .map((s) => String(s.student_id)),
    };
  };
  const visibleStudents = (actor: AuthUser): LearningStudent[] => {
    const isAdmin = actor.roles.some((r) => r.name === "administrator");
    if (isAdmin) admin(actor);
    const rows = isAdmin
      ? ctx.db
          .prepare("SELECT id FROM learning_students ORDER BY created_at,id")
          .all()
      : ctx.db
          .prepare(
            `SELECT id FROM learning_students WHERE id IN (SELECT student_id FROM learning_student_accounts WHERE user_id=? UNION SELECT student_id FROM learning_staff_students WHERE staff_id=?) ORDER BY created_at,id`,
          )
          .all(actor.id, actor.id);
    return rows.map((r) => student(String(r.id)));
  };
  // Auth owns its database: resolve IDs solely through its public administrator API.
  const validateAccounts = (actor: AuthUser, accountIds: string[]) => {
    const missing = new Set(accountIds);
    for (let page = 1; missing.size; page++) {
      const result = ctx.auth.listUsers(actor.id, "", page, 100);
      for (const user of result.items) missing.delete(user.id);
      if (page * result.pageSize >= result.total) break;
    }
    if (missing.size)
      throw new AppError(404, "USER_NOT_FOUND", "关联账户不存在");
  };
  const setGrants = (studentId: string, grants: LearningSubjectGrant[]) => {
    ctx.db
      .prepare("DELETE FROM learning_student_subjects WHERE student_id=?")
      .run(studentId);
    for (const g of grants)
      ctx.db
        .prepare(
          "INSERT INTO learning_student_subjects(student_id,subject,start_date,end_date) VALUES (?,?,?,?)",
        )
        .run(studentId, g.subject, g.startDate, g.endDate);
    const today = new Date(ctx.now()).toISOString().slice(0, 10);
    ctx.db.prepare("UPDATE learning_students SET subjects=? WHERE id=?").run(
      JSON.stringify(
        grants
          .filter(
            (g) => g.startDate <= today && (!g.endDate || g.endDate >= today),
          )
          .map((g) => g.subject)
          .sort(),
      ),
      studentId,
    );
  };
  const setAssignments = (userId: string, studentIds: string[]) => {
    studentIds.forEach(student);
    ctx.db
      .prepare("DELETE FROM learning_staff_students WHERE staff_id=?")
      .run(userId);
    for (const studentId of studentIds)
      ctx.db
        .prepare(
          "INSERT INTO learning_staff_students(staff_id,student_id) VALUES (?,?)",
        )
        .run(userId, studentId);
  };
  router.get("/me", (c) => {
    const user = ctx.actor(c);
    return c.json({
      user,
      students: visibleStudents(user),
      staff: ctx.db
        .prepare("SELECT 1 FROM learning_staff WHERE user_id=?")
        .get(user.id)
        ? staff(user.id)
        : null,
    });
  });
  router.get("/subjects/available", (c) => c.json(LEARNING_SUBJECTS));
  router.get("/students", (c) => {
    const parsed = z
      .object({
        name: z.string().max(100).optional(),
        grade: z.string().max(50).optional(),
      })
      .strict()
      .safeParse(c.req.query());
    if (!parsed.success)
      throw new AppError(400, "INVALID_REQUEST", "查询参数无效");
    return c.json(
      visibleStudents(ctx.actor(c)).filter(
        (s) =>
          (!parsed.data.name || s.name.includes(parsed.data.name)) &&
          (!parsed.data.grade || s.grade === parsed.data.grade),
      ),
    );
  });
  router.post("/students", async (c) => {
    const actor = ctx.actor(c);
    admin(actor);
    const input = await parseJsonBody(c, profile);
    validateAccounts(actor, input.accountIds);
    const studentId = randomUUID();
    ctx.transaction(() => {
      ctx.db
        .prepare(
          "INSERT INTO learning_students(id,name,grade,subjects,created_at) VALUES (?,?,?,?,?)",
        )
        .run(studentId, input.name, input.grade, "[]", ctx.now());
      for (const userId of input.accountIds)
        ctx.db
          .prepare(
            "INSERT INTO learning_student_accounts(student_id,user_id) VALUES (?,?)",
          )
          .run(studentId, userId);
      setGrants(
        studentId,
        input.subjects.map((subject) => ({
          subject,
          startDate: new Date(ctx.now()).toISOString().slice(0, 10),
          endDate: null,
        })),
      );
    });
    return c.json(student(studentId), 201);
  });
  router.get("/students/:id", (c) => {
    ctx.requireStudent(ctx.actor(c), c.req.param("id"));
    return c.json(student(c.req.param("id")));
  });
  router.patch("/students/:id", async (c) => {
    const actor = ctx.actor(c);
    admin(actor);
    const studentId = c.req.param("id");
    student(studentId);
    const input = await parseJsonBody(
      c,
      profile.partial().refine((s) => Object.keys(s).length > 0),
    );
    admin(ctx.actor(c));
    if (input.accountIds) validateAccounts(actor, input.accountIds);
    ctx.transaction(() => {
      const current = student(studentId);
      ctx.db
        .prepare("UPDATE learning_students SET name=?,grade=? WHERE id=?")
        .run(
          input.name ?? current.name,
          input.grade ?? current.grade,
          studentId,
        );
      if (input.accountIds) {
        for (const a of current.accounts)
          if (!input.accountIds.includes(a.userId))
            ctx.db
              .prepare(
                "DELETE FROM learning_student_accounts WHERE student_id=? AND user_id=?",
              )
              .run(studentId, a.userId);
        for (const userId of input.accountIds)
          ctx.db
            .prepare(
              "INSERT OR IGNORE INTO learning_student_accounts(student_id,user_id) VALUES (?,?)",
            )
            .run(studentId, userId);
      }
      if (input.subjects)
        setGrants(
          studentId,
          input.subjects.map((subject) => ({
            subject,
            startDate: new Date(ctx.now()).toISOString().slice(0, 10),
            endDate: null,
          })),
        );
    });
    return c.json(student(studentId));
  });
  router.delete("/students/:id", async (c) => {
    await parseJsonBody(c, empty);
    admin(ctx.actor(c));
    const studentId = c.req.param("id");
    student(studentId);
    const historyTables = [
      "learning_homework",
      "learning_vocabulary_plans",
      "learning_vocabulary_cards",
      "learning_vocabulary_questions",
      "learning_vocabulary_attempts",
      "learning_vocabulary_logs",
    ];
    for (const table of historyTables) {
      if (
        ctx.db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
          .get(table) &&
        ctx.db
          .prepare(`SELECT 1 FROM ${table} WHERE student_id=? LIMIT 1`)
          .get(studentId)
      )
        throw new AppError(409, "STUDENT_IN_USE", "学生已有学习记录，不能删除");
    }
    try {
      ctx.db
        .prepare("DELETE FROM learning_students WHERE id=?")
        .run(c.req.param("id"));
    } catch (error) {
      if (error instanceof Error && error.message.includes("FOREIGN KEY"))
        throw new AppError(409, "STUDENT_IN_USE", "学生已有学习记录，不能删除");
      throw error;
    }
    return c.json({ ok: true });
  });
  router.get("/students/:id/accounts", (c) => {
    admin(ctx.actor(c));
    return c.json(student(c.req.param("id")).accounts);
  });
  router.post("/students/:id/accounts/:userId", async (c) => {
    const actor = ctx.actor(c);
    admin(actor);
    await parseJsonBody(c, empty);
    student(c.req.param("id"));
    validateAccounts(actor, [c.req.param("userId")]);
    ctx.db
      .prepare(
        "INSERT OR IGNORE INTO learning_student_accounts(student_id,user_id) VALUES (?,?)",
      )
      .run(c.req.param("id"), c.req.param("userId"));
    return c.json(student(c.req.param("id")));
  });
  router.delete("/students/:id/accounts/:userId", async (c) => {
    await parseJsonBody(c, empty);
    admin(ctx.actor(c));
    ctx.transaction(() => {
      const current = student(c.req.param("id"));
      if (!current.accounts.some((a) => a.userId === c.req.param("userId")))
        throw new AppError(404, "MAPPING_NOT_FOUND", "账户关联不存在");
      if (current.accounts.length <= 1)
        throw new AppError(409, "LAST_ACCOUNT", "学生至少需要保留一个关联账户");
      ctx.db
        .prepare(
          "DELETE FROM learning_student_accounts WHERE student_id=? AND user_id=?",
        )
        .run(current.id, c.req.param("userId"));
    });
    return c.json(student(c.req.param("id")));
  });
  router.put("/students/:id/default", async (c) => {
    const input = await parseJsonBody(
      c,
      z.object({ userId: id.optional() }).strict(),
    );
    const actor = ctx.actor(c);
    const userId = input.userId ?? actor.id;
    if (userId !== actor.id) admin(actor);
    ctx.transaction(() => {
      if (!student(c.req.param("id")).accounts.some((a) => a.userId === userId))
        throw new AppError(404, "MAPPING_NOT_FOUND", "账户尚未关联此学生");
      ctx.db
        .prepare(
          "UPDATE learning_student_accounts SET is_default=0 WHERE user_id=?",
        )
        .run(userId);
      ctx.db
        .prepare(
          "UPDATE learning_student_accounts SET is_default=1 WHERE student_id=? AND user_id=?",
        )
        .run(c.req.param("id"), userId);
    });
    return c.json(student(c.req.param("id")));
  });
  router.get("/accounts/:userId/students", (c) => {
    const actor = ctx.actor(c);
    if (actor.id !== c.req.param("userId")) admin(actor);
    return c.json(
      ctx.db
        .prepare(
          "SELECT student_id FROM learning_student_accounts WHERE user_id=? ORDER BY is_default DESC,student_id",
        )
        .all(c.req.param("userId"))
        .map((r) => student(String(r.student_id))),
    );
  });
  router.get("/students/:id/subjects", (c) => {
    ctx.requireStudent(ctx.actor(c), c.req.param("id"));
    return c.json(
      ctx.db
        .prepare(
          "SELECT subject,start_date,end_date FROM learning_student_subjects WHERE student_id=? ORDER BY subject",
        )
        .all(c.req.param("id"))
        .map((r) => ({
          subject: r.subject,
          startDate: r.start_date,
          endDate: r.end_date,
        })),
    );
  });
  router.put("/students/:id/subjects", async (c) => {
    admin(ctx.actor(c));
    student(c.req.param("id"));
    const input = await parseJsonBody(c, grantsInput);
    admin(ctx.actor(c));
    ctx.transaction(() => setGrants(c.req.param("id"), input.subjects));
    return c.json(student(c.req.param("id")));
  });
  router.get("/staff", (c) => {
    admin(ctx.actor(c));
    return c.json(
      ctx.db
        .prepare("SELECT user_id FROM learning_staff ORDER BY kind,user_id")
        .all()
        .map((r) => staff(String(r.user_id))),
    );
  });
  router.post("/staff", async (c) => {
    const actor = ctx.actor(c);
    admin(actor);
    const input = await parseJsonBody(c, staffInput);
    validateAccounts(actor, [input.userId]);
    ctx.transaction(() => {
      if (
        ctx.db
          .prepare("SELECT 1 FROM learning_staff WHERE user_id=?")
          .get(input.userId)
      )
        throw new AppError(
          409,
          "STAFF_EXISTS",
          "教师与助教身份互斥，请先移除已有身份",
        );
      ctx.db
        .prepare(
          "INSERT INTO learning_staff(user_id,kind,subjects) VALUES (?,?,?)",
        )
        .run(input.userId, input.kind, JSON.stringify(input.subjects));
      setAssignments(input.userId, input.studentIds);
    });
    return c.json(staff(input.userId), 201);
  });
  router.get("/staff/:userId", (c) => {
    const actor = ctx.actor(c);
    if (actor.id !== c.req.param("userId")) admin(actor);
    return c.json(staff(c.req.param("userId")));
  });
  router.patch("/staff/:userId", async (c) => {
    admin(ctx.actor(c));
    const userId = c.req.param("userId");
    const input = await parseJsonBody(
      c,
      staffInput
        .omit({ userId: true, kind: true })
        .partial()
        .refine((s) => Object.keys(s).length > 0),
    );
    admin(ctx.actor(c));
    ctx.transaction(() => {
      staff(userId);
      if (input.subjects)
        ctx.db
          .prepare("UPDATE learning_staff SET subjects=? WHERE user_id=?")
          .run(JSON.stringify(input.subjects), userId);
      if (input.studentIds) setAssignments(userId, input.studentIds);
    });
    return c.json(staff(userId));
  });
  router.delete("/staff/:userId", async (c) => {
    await parseJsonBody(c, empty);
    admin(ctx.actor(c));
    staff(c.req.param("userId"));
    ctx.db
      .prepare("DELETE FROM learning_staff WHERE user_id=?")
      .run(c.req.param("userId"));
    return c.json({ ok: true });
  });
  return router;
}
