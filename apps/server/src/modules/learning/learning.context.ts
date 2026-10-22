import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AuthUser } from "@ai-tutor/shared";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import type { AuthService } from "../auth/auth.service";
import { AppError } from "../../http/errors";

export interface LearningContext {
  db: DatabaseSync;
  auth: AuthService;
  now: () => number;
  actor(c: Context): AuthUser;
  requireAdmin(actor: AuthUser): void;
  requireStudent(
    actor: AuthUser,
    studentId: string,
    mode?: "read" | "teach",
  ): void;
  transaction<T>(fn: () => T): T;
}

export function createLearningContext(options: {
  databasePath: string;
  auth: AuthService;
  now?: () => number;
}): LearningContext {
  if (options.databasePath !== ":memory:")
    mkdirSync(dirname(options.databasePath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(options.databasePath);
  if (options.databasePath !== ":memory:")
    chmodSync(options.databasePath, 0o600);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS learning_students(id TEXT PRIMARY KEY,name TEXT NOT NULL,grade TEXT NOT NULL,subjects TEXT NOT NULL,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS learning_student_subjects(student_id TEXT NOT NULL REFERENCES learning_students(id) ON DELETE CASCADE,subject TEXT NOT NULL,start_date TEXT NOT NULL,end_date TEXT,PRIMARY KEY(student_id,subject));
    CREATE TABLE IF NOT EXISTS learning_student_accounts(student_id TEXT NOT NULL REFERENCES learning_students(id) ON DELETE CASCADE,user_id TEXT NOT NULL,is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN(0,1)),PRIMARY KEY(student_id,user_id));
    CREATE UNIQUE INDEX IF NOT EXISTS learning_one_default ON learning_student_accounts(user_id) WHERE is_default=1;
    CREATE TABLE IF NOT EXISTS learning_staff(user_id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN('teacher','assistant')),subjects TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS learning_staff_students(staff_id TEXT NOT NULL REFERENCES learning_staff(user_id) ON DELETE CASCADE,student_id TEXT NOT NULL REFERENCES learning_students(id) ON DELETE CASCADE,PRIMARY KEY(staff_id,student_id));`);
  let savepointId = 0;
  let transactionDepth = 0;
  return {
    db,
    auth: options.auth,
    now: options.now ?? Date.now,
    actor(c) {
      const user = options.auth.authenticate(getCookie(c, "ai_tutor_session"))
        .session.user;
      const today = new Date((options.now ?? Date.now)())
        .toISOString()
        .slice(0, 10);
      db.prepare(
        `UPDATE learning_students SET subjects=COALESCE((SELECT json_group_array(subject) FROM (SELECT subject FROM learning_student_subjects WHERE student_id=learning_students.id AND start_date<=? AND (end_date IS NULL OR end_date>=?) ORDER BY subject)), '[]')`,
      ).run(today, today);
      return user;
    },
    requireAdmin: (actor) => options.auth.requireAdmin(actor.id),
    requireStudent(actor, studentId, mode = "read") {
      if (
        !db.prepare("SELECT 1 FROM learning_students WHERE id=?").get(studentId)
      )
        throw new AppError(404, "STUDENT_NOT_FOUND", "学生不存在");
      if (actor.roles.some((role) => role.name === "administrator")) {
        options.auth.requireAdmin(actor.id);
        return;
      }
      if (
        mode === "read" &&
        db
          .prepare(
            "SELECT 1 FROM learning_student_accounts WHERE student_id=? AND user_id=?",
          )
          .get(studentId, actor.id)
      )
        return;
      if (
        db
          .prepare(
            "SELECT 1 FROM learning_staff_students s JOIN learning_staff f ON f.user_id=s.staff_id WHERE s.student_id=? AND s.staff_id=?",
          )
          .get(studentId, actor.id)
      )
        return;
      throw new AppError(403, "FORBIDDEN", "无权访问此学生");
    },
    transaction<T>(fn: () => T): T {
      const savepoint =
        transactionDepth > 0 ? `learning_${++savepointId}` : null;
      db.exec(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
      transactionDepth++;
      try {
        const result = fn();
        db.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
        return result;
      } catch (error) {
        if (savepoint)
          db.exec(
            `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`,
          );
        else db.exec("ROLLBACK");
        throw error;
      } finally {
        transactionDepth--;
      }
    },
  };
}
