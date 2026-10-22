import { randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  AuthUser,
  VocabularyPlan,
  VocabularyToday,
  VocabularyQuestion,
  VocabularyAnswer,
  VocabularyPlanStats,
} from "@ai-tutor/shared";
import type { LearningContext } from "../learning/learning.context";
import { AppError } from "../../http/errors";
import { LexarborClient, type VocabularyOptions } from "./lexarbor";
import { schedule, newCard, hideLetters, memoryStage } from "./fsrs";
const planSchema = z.object({
  id: z.string(),
  studentId: z.string(),
  bookId: z.string(),
  unitIds: z.array(z.string()),
  dailyNewWords: z.number(),
  controller: z.enum(["student", "teacher"]),
  controllerTeacherId: z.string().nullable(),
  status: z.enum(["active", "completed", "ended"]),
  startDate: z.string(),
  totalWords: z.number(),
  version: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
  teacherAdjustedAt: z.number().nullable(),
  scopeKeys: z.array(z.string()),
  scopeWords: z.array(z.string()),
});
const memorySchema = z.object({
  state: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  stability: z.number().nullable(),
  difficulty: z.number().nullable(),
  due: z.number(),
  reps: z.number(),
  lapses: z.number(),
  lastReviewedAt: z.number().nullable(),
  learningStep: z.number().nullable(),
});
const cardSchema = memorySchema.extend({
  wordKey: z.string(),
  meaningKey: z.string(),
  word: z.string(),
  meaning: z.string(),
  bookId: z.string(),
  wordId: z.string(),
  meaningId: z.string(),
  firstLearnedAt: z.number(),
  firstLearnedPlanId: z.string().nullable(),
});
const answerSchema = z.object({
  questionId: z.string(),
  result: z.enum(["correct", "wrong", "unknown"]),
  rating: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  correctOptionId: z.string().nullable(),
  word: z.string(),
  answeredAt: z.number(),
});
const questionSchema = z.object({
  id: z.string(),
  studentId: z.string(),
  planId: z.string().nullable(),
  kind: z.enum(["new", "review", "extra"]),
  direction: z.enum(["englishToChinese", "chineseToEnglish", "fillLetters"]),
  prompt: z.string(),
  options: z.array(z.object({ id: z.string(), text: z.string() })),
  pattern: z.array(z.string().nullable()).nullable(),
  hidden: z.array(z.string()).nullable(),
  correctOptionId: z.string().nullable(),
  word: z.string(),
  meaning: z.string(),
  wordKey: z.string(),
  meaningKey: z.string(),
  bookId: z.string(),
  wordId: z.string(),
  meaningId: z.string(),
  issuedAt: z.number(),
  expiresAt: z.number(),
  answeredAt: z.number().nullable(),
  answer: answerSchema.nullable(),
});
type SavedQuestion = z.infer<typeof questionSchema>;
type Card = z.infer<typeof cardSchema>;
const daySchema = z.object({
  planId: z.string(),
  localDate: z.string(),
  newWordsTarget: z.number(),
  learned: z.array(z.string()),
  due: z.array(z.string()),
  reviewed: z.array(z.string()),
  completedAt: z.number().nullable(),
});
type Day = z.infer<typeof daySchema>;
const rowSchema = z.object({ data: z.string() });
export const planInputSchema = z.object({
  studentId: z.string().min(1),
  bookId: z.string().trim().min(1),
  unitIds: z.array(z.string().trim().min(1)).max(200).default([]),
  dailyNewWords: z.number().int().min(1).max(500),
  timezoneOffset: z.number().int().min(-720).max(840).default(0),
});
export const planUpdateSchema = z.object({
  version: z.number().int().min(0),
  bookId: z.string().trim().min(1).optional(),
  unitIds: z.array(z.string().trim().min(1)).max(200).optional(),
  dailyNewWords: z.number().int().min(1).max(500).optional(),
});
export function localDate(now: number, offset = 0) {
  return new Date(now + offset * 60000).toISOString().slice(0, 10);
}
export function cardKey(word: string, meaning: string) {
  return JSON.stringify([
    word.trim().toLowerCase(),
    meaning.trim().toLowerCase(),
  ]);
}
export function initializeVocabulary(ctx: LearningContext) {
  ctx.db
    .exec(`CREATE TABLE IF NOT EXISTS learning_vocabulary_plans(id TEXT PRIMARY KEY,student_id TEXT NOT NULL REFERENCES learning_students(id),controller TEXT NOT NULL,controller_teacher_id TEXT,status TEXT NOT NULL,version INTEGER NOT NULL,data TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS learning_vocabulary_one_active ON learning_vocabulary_plans(student_id) WHERE status='active';
CREATE TABLE IF NOT EXISTS learning_vocabulary_changes(id TEXT PRIMARY KEY,plan_id TEXT NOT NULL REFERENCES learning_vocabulary_plans(id) ON DELETE CASCADE,actor_id TEXT NOT NULL,actor_type TEXT NOT NULL,action TEXT NOT NULL,at INTEGER NOT NULL,before_data TEXT,after_data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS learning_vocabulary_cards(student_id TEXT NOT NULL REFERENCES learning_students(id),card_key TEXT NOT NULL,due INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(student_id,card_key));
CREATE TABLE IF NOT EXISTS learning_vocabulary_questions(id TEXT PRIMARY KEY,student_id TEXT NOT NULL REFERENCES learning_students(id),plan_id TEXT REFERENCES learning_vocabulary_plans(id) ON DELETE CASCADE,kind TEXT NOT NULL,issued_at INTEGER NOT NULL,answered_at INTEGER,expires_at INTEGER NOT NULL,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS learning_vocabulary_attempts(question_id TEXT PRIMARY KEY REFERENCES learning_vocabulary_questions(id) ON DELETE CASCADE,student_id TEXT NOT NULL REFERENCES learning_students(id),card_key TEXT NOT NULL,direction TEXT NOT NULL,result TEXT NOT NULL,at INTEGER NOT NULL,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS learning_vocabulary_logs(id TEXT PRIMARY KEY,student_id TEXT NOT NULL REFERENCES learning_students(id),card_key TEXT NOT NULL,at INTEGER NOT NULL,state_before INTEGER,state_after INTEGER,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS learning_vocabulary_days(plan_id TEXT NOT NULL REFERENCES learning_vocabulary_plans(id) ON DELETE CASCADE,local_date TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(plan_id,local_date));`);
}
export class VocabularyService {
  readonly catalog: LexarborClient;
  constructor(
    readonly ctx: LearningContext,
    options: VocabularyOptions = {},
  ) {
    initializeVocabulary(ctx);
    this.catalog = new LexarborClient(options);
  }
  authorize(actor: AuthUser, studentId: string, teach = false) {
    this.ctx.requireStudent(actor, studentId, teach ? "teach" : "read");
    const student = this.ctx.db
      .prepare("SELECT subjects FROM learning_students WHERE id=?")
      .get(studentId);
    const subjects = z
      .array(z.string())
      .parse(JSON.parse(String(student?.subjects)));
    if (!subjects.includes("english"))
      throw new AppError(403, "SUBJECT_FORBIDDEN", "学生未开通英语");
    if (teach && !actor.roles.some((r) => r.name === "administrator")) {
      const staff = this.ctx.db
        .prepare("SELECT subjects FROM learning_staff WHERE user_id=?")
        .get(actor.id);
      if (
        !staff ||
        !z
          .array(z.string())
          .parse(JSON.parse(String(staff.subjects)))
          .includes("english")
      )
        throw new AppError(403, "SUBJECT_FORBIDDEN", "需要英语教学权限");
    }
  }
  isTeacher(actor: AuthUser, studentId: string) {
    if (
      this.ctx.db
        .prepare(
          "SELECT 1 FROM learning_student_accounts WHERE student_id=? AND user_id=?",
        )
        .get(studentId, actor.id)
    )
      return false;
    this.authorize(actor, studentId, true);
    return true;
  }
  getPlan(id: string): VocabularyPlan {
    const row = this.ctx.db
      .prepare("SELECT data FROM learning_vocabulary_plans WHERE id=?")
      .get(id);
    if (!row) throw new AppError(404, "VOCAB_PLAN_NOT_FOUND", "计划不存在");
    return planSchema.parse(JSON.parse(rowSchema.parse(row).data));
  }
  plans(studentId: string) {
    return this.ctx.db
      .prepare(
        "SELECT data FROM learning_vocabulary_plans WHERE student_id=? ORDER BY rowid DESC",
      )
      .all(studentId)
      .map((r) => planSchema.parse(JSON.parse(rowSchema.parse(r).data)));
  }
  active(studentId: string) {
    return this.plans(studentId).find((p) => p.status === "active") ?? null;
  }
  cards(studentId: string): Card[] {
    return this.ctx.db
      .prepare(
        "SELECT data FROM learning_vocabulary_cards WHERE student_id=? ORDER BY due,card_key",
      )
      .all(studentId)
      .map((r) => cardSchema.parse(JSON.parse(rowSchema.parse(r).data)));
  }
  private savePlan(
    plan: VocabularyPlan,
    actor: AuthUser | null,
    action: string,
    before: VocabularyPlan | null,
  ) {
    this.ctx.db
      .prepare(
        "INSERT INTO learning_vocabulary_plans(id,student_id,controller,controller_teacher_id,status,version,data) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET controller=excluded.controller,controller_teacher_id=excluded.controller_teacher_id,status=excluded.status,version=excluded.version,data=excluded.data",
      )
      .run(
        plan.id,
        plan.studentId,
        plan.controller,
        plan.controllerTeacherId,
        plan.status,
        plan.version,
        JSON.stringify(plan),
      );
    this.ctx.db
      .prepare(
        "INSERT INTO learning_vocabulary_changes VALUES(?,?,?,?,?,?,?,?)",
      )
      .run(
        randomUUID(),
        plan.id,
        actor?.id ?? plan.studentId,
        actor && this.isTeacher(actor, plan.studentId) ? "teacher" : "student",
        action,
        this.ctx.now(),
        before ? JSON.stringify(before) : null,
        JSON.stringify(plan),
      );
  }
  async createPlan(
    actor: AuthUser,
    input: z.input<typeof planInputSchema>,
    controller?: "student" | "teacher",
    signal?: AbortSignal,
  ) {
    const value = planInputSchema.parse(input);
    const teacher =
      controller === "teacher" || this.isTeacher(actor, value.studentId);
    this.authorize(actor, value.studentId, teacher);
    if (this.active(value.studentId))
      throw new AppError(
        409,
        "VOCAB_ACTIVE_EXISTS",
        "学生已有进行中计划，请调整原计划",
      );
    const entries = await this.catalog.scope(
      value.bookId,
      value.unitIds,
      signal,
    );
    if (!entries.length)
      throw new AppError(422, "VOCAB_SCOPE_EMPTY", "范围内没有词汇");
    const now = this.ctx.now();
    const plan: VocabularyPlan = {
      ...value,
      id: randomUUID(),
      controller: teacher ? "teacher" : "student",
      controllerTeacherId: teacher ? actor.id : null,
      status: "active",
      startDate: localDate(now, value.timezoneOffset),
      totalWords: new Set(entries.map((e) => e.normalizedWord)).size,
      version: 0,
      createdAt: now,
      updatedAt: now,
      teacherAdjustedAt: null,
      scopeKeys: entries.map((e) => cardKey(e.normalizedWord, e.meaningKey)),
      scopeWords: [...new Set(entries.map((e) => e.normalizedWord))],
    };
    return this.ctx.transaction(() => {
      if (this.active(plan.studentId))
        throw new AppError(409, "VOCAB_ACTIVE_EXISTS", "学生已有进行中计划");
      this.savePlan(plan, actor, "create", null);
      return plan;
    });
  }
  async updatePlan(
    actor: AuthUser,
    id: string,
    raw: z.input<typeof planUpdateSchema>,
    signal?: AbortSignal,
  ) {
    const input = planUpdateSchema.parse(raw);
    const before = this.getPlan(id);
    const teacher = this.isTeacher(actor, before.studentId);
    this.authorize(actor, before.studentId, teacher);
    this.ensureMutable(before, input.version);
    if (
      !teacher &&
      before.controller === "teacher" &&
      (input.bookId !== undefined ||
        input.unitIds !== undefined ||
        (input.dailyNewWords !== undefined &&
          input.dailyNewWords <= before.dailyNewWords))
    )
      throw new AppError(
        403,
        "VOCAB_PLAN_FORBIDDEN",
        "教师计划只能提高每日新词数",
      );
    const plan = {
      ...before,
      ...(input.bookId === undefined ? {} : { bookId: input.bookId }),
      ...(input.unitIds === undefined ? {} : { unitIds: input.unitIds }),
      ...(input.dailyNewWords === undefined
        ? {}
        : { dailyNewWords: input.dailyNewWords }),
      version: before.version + 1,
      updatedAt: this.ctx.now(),
      teacherAdjustedAt: teacher ? this.ctx.now() : before.teacherAdjustedAt,
    };
    if (input.bookId !== undefined || input.unitIds !== undefined) {
      const entries = await this.catalog.scope(
        plan.bookId,
        plan.unitIds,
        signal,
      );
      if (!entries.length)
        throw new AppError(422, "VOCAB_SCOPE_EMPTY", "范围内没有词汇");
      plan.scopeKeys = entries.map((e) =>
        cardKey(e.normalizedWord, e.meaningKey),
      );
      plan.scopeWords = [...new Set(entries.map((e) => e.normalizedWord))];
      plan.totalWords = plan.scopeWords.length;
    }
    return this.ctx.transaction(() => {
      this.ensureMutable(this.getPlan(id), input.version);
      this.savePlan(plan, actor, "update", before);
      return plan;
    });
  }
  private ensureMutable(plan: VocabularyPlan, version: number) {
    if (plan.status !== "active")
      throw new AppError(409, "VOCAB_PLAN_INACTIVE", "计划已结束");
    if (plan.version !== version)
      throw new AppError(
        409,
        "VOCAB_VERSION_CONFLICT",
        "计划已变更，请刷新后重试",
      );
  }
  transition(
    actor: AuthUser,
    id: string,
    version: number,
    action: "end" | "release",
  ) {
    return this.ctx.transaction(() => {
      const before = this.getPlan(id);
      const teacher = this.isTeacher(actor, before.studentId);
      this.authorize(actor, before.studentId, teacher);
      this.ensureMutable(before, version);
      if (
        (action === "release" && !teacher) ||
        (action === "end" && !teacher && before.controller === "teacher")
      )
        throw new AppError(403, "VOCAB_PLAN_FORBIDDEN", "没有计划控制权限");
      if (action === "release" && before.controller === "student")
        return before;
      const plan = {
        ...before,
        version: before.version + 1,
        updatedAt: this.ctx.now(),
        ...(action === "end"
          ? { status: "ended" as const }
          : { controller: "student" as const, controllerTeacherId: null }),
      };
      this.savePlan(plan, actor, action, before);
      return plan;
    });
  }
  endPlan(actor: AuthUser, id: string, version: number) {
    return this.transition(actor, id, version, "end");
  }
  releasePlan(actor: AuthUser, id: string, version: number) {
    return this.transition(actor, id, version, "release");
  }
  private readDay(planId: string, date: string): Day | null {
    const row = this.ctx.db
      .prepare(
        "SELECT data FROM learning_vocabulary_days WHERE plan_id=? AND local_date=?",
      )
      .get(planId, date);
    return row ? daySchema.parse(JSON.parse(rowSchema.parse(row).data)) : null;
  }
  private saveDay(day: Day) {
    if (
      day.completedAt === null &&
      day.learned.length >= day.newWordsTarget &&
      day.due.every((k) => day.reviewed.includes(k))
    )
      day.completedAt = this.ctx.now();
    this.ctx.db
      .prepare(
        "INSERT INTO learning_vocabulary_days VALUES(?,?,?) ON CONFLICT(plan_id,local_date) DO UPDATE SET data=excluded.data",
      )
      .run(day.planId, day.localDate, JSON.stringify(day));
  }
  async today(
    studentId: string,
    offset = 0,
    signal?: AbortSignal,
  ): Promise<VocabularyToday> {
    const plan = this.active(studentId);
    if (!plan)
      throw new AppError(
        409,
        "VOCAB_NO_ACTIVE_PLAN",
        "没有进行中计划，可独立复习",
      );
    const date = localDate(this.ctx.now(), offset);
    let day = this.readDay(plan.id, date);
    if (!day) {
      const entries = await this.catalog.scope(
        plan.bookId,
        plan.unitIds,
        signal,
      );
      const keys = new Set(
        entries.map((e) => cardKey(e.normalizedWord, e.meaningKey)),
      );
      const cards = this.cards(studentId),
        learned = new Set(cards.map((c) => cardKey(c.wordKey, c.meaningKey)));
      const remaining = new Set(
        entries
          .filter((e) => !learned.has(cardKey(e.normalizedWord, e.meaningKey)))
          .map((e) => e.normalizedWord),
      );
      day = {
        planId: plan.id,
        localDate: date,
        newWordsTarget: Math.min(plan.dailyNewWords, remaining.size),
        learned: [],
        due: cards
          .filter(
            (c) =>
              c.due <= this.ctx.now() &&
              keys.has(cardKey(c.wordKey, c.meaningKey)),
          )
          .map((c) => cardKey(c.wordKey, c.meaningKey)),
        reviewed: [],
        completedAt: null,
      };
      this.ctx.transaction(() => {
        if (!this.readDay(plan.id, date)) this.saveDay(day!);
      });
      day = this.readDay(plan.id, date)!;
    }
    return {
      planId: plan.id,
      localDate: date,
      newWordsTarget: day.newWordsTarget,
      newWordsLearned: day.learned.length,
      dueReviewsInScope: day.due.length,
      reviewedInScope: day.reviewed.length,
      allDueReviews: this.cards(studentId).filter(
        (c) => c.due <= this.ctx.now(),
      ).length,
      completedAt: day.completedAt,
    };
  }
  private questionView(q: SavedQuestion): VocabularyQuestion {
    return {
      id: q.id,
      kind: q.kind,
      direction: q.direction,
      prompt: q.prompt,
      options: q.options,
      pattern: q.pattern,
      expiresAt: q.expiresAt,
      answeredAt: q.answeredAt,
    };
  }
  question(studentId: string, id: string): SavedQuestion {
    const row = this.ctx.db
      .prepare(
        "SELECT data FROM learning_vocabulary_questions WHERE id=? AND student_id=?",
      )
      .get(id, studentId);
    if (!row) throw new AppError(404, "VOCAB_QUESTION_NOT_FOUND", "题目不存在");
    return questionSchema.parse(JSON.parse(rowSchema.parse(row).data));
  }
  async next(
    studentId: string,
    kind: "new" | "review" | "extra",
    offset = 0,
    free = false,
    signal?: AbortSignal,
  ): Promise<{ question?: VocabularyQuestion; done?: string }> {
    const now = this.ctx.now(),
      plan = this.active(studentId);
    if (free && plan)
      throw new AppError(409, "VOCAB_ACTIVE_EXISTS", "请使用当前计划复习");
    if (!free && !plan)
      throw new AppError(409, "VOCAB_NO_ACTIVE_PLAN", "没有进行中计划");
    if (free && kind !== "review")
      throw new AppError(400, "INVALID_REQUEST", "独立复习不学习新词");
    const pending = this.ctx.db
      .prepare(
        "SELECT data FROM learning_vocabulary_questions WHERE student_id=? AND kind=? AND answered_at IS NULL AND expires_at>? AND plan_id IS ? ORDER BY issued_at,id LIMIT 1",
      )
      .get(studentId, kind, now, free ? null : plan!.id);
    if (pending)
      return {
        question: this.questionView(
          questionSchema.parse(JSON.parse(rowSchema.parse(pending).data)),
        ),
      };
    const day = plan ? this.readDay(plan.id, localDate(now, offset)) : null;
    if (kind === "extra" && !day?.completedAt)
      throw new AppError(409, "VOCAB_DAY_INCOMPLETE", "请先完成当天任务");
    if (
      kind === "new" &&
      (day?.learned.length ?? 0) >= (day?.newWordsTarget ?? plan!.dailyNewWords)
    )
      return { done: "new-words-completed" };
    if (kind === "review") {
      const due = this.cards(studentId).filter((c) => c.due <= now);
      const deadline = AbortSignal.timeout(20000);
      const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
      for (const card of due) {
        const latest = this.ctx.db
          .prepare(
            "SELECT data FROM learning_vocabulary_questions WHERE student_id=? AND json_extract(data,'$.wordKey')=? AND json_extract(data,'$.meaningKey')=? ORDER BY issued_at DESC,id DESC LIMIT 1",
          )
          .get(studentId, card.wordKey, card.meaningKey);
        if (!latest) continue;
        const location = questionSchema.parse(
          JSON.parse(rowSchema.parse(latest).data),
        );
        try {
          const q = await this.generate(
            studentId,
            plan?.id ?? null,
            "review",
            {
              ...card,
              bookId: location.bookId,
              wordId: location.wordId,
              meaningId: location.meaningId,
            },
            now,
            bounded,
          );
          this.saveQuestions([q]);
          return { question: this.questionView(q) };
        } catch (error) {
          if (
            error instanceof AppError &&
            (error.status === 404 || error.status === 422)
          )
            continue;
          throw error;
        }
      }
      return {
        done: due.length ? "no-reviewable-due-cards" : "no-due-reviews",
      };
    }
    const entries = await this.catalog.scope(
      plan!.bookId,
      plan!.unitIds,
      signal,
    );
    const cards = this.cards(studentId);
    const keys = new Set(cards.map((c) => cardKey(c.wordKey, c.meaningKey)));
    const unlearned = entries.filter(
      (e) => !keys.has(cardKey(e.normalizedWord, e.meaningKey)),
    );
    if (!unlearned.length) {
      this.ctx.transaction(() => {
        const current = this.getPlan(plan!.id);
        if (current.status === "active")
          this.savePlan(
            {
              ...current,
              status: "completed",
              totalWords: new Set(entries.map((e) => e.normalizedWord)).size,
              version: current.version + 1,
              updatedAt: now,
            },
            null,
            "complete",
            current,
          );
      });
      return { done: "scope-exhausted" };
    }
    const deadline = AbortSignal.timeout(20000);
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
    for (const word of new Set(unlearned.map((e) => e.normalizedWord))) {
      const batch: SavedQuestion[] = [];
      for (const e of unlearned.filter((e) => e.normalizedWord === word)) {
        const card: Card = {
          ...newCard(now),
          wordKey: e.normalizedWord,
          meaningKey: e.meaningKey,
          word: e.word,
          meaning: e.meaning,
          bookId: plan!.bookId,
          wordId: e.wordId,
          meaningId: e.meaningId,
          firstLearnedAt: now,
          firstLearnedPlanId: plan!.id,
        };
        const unitId = plan!.unitIds.length
          ? e.positions.find((p) => plan!.unitIds.includes(p.unitId))?.unitId
          : undefined;
        try {
          batch.push(
            await this.generate(
              studentId,
              plan!.id,
              kind,
              card,
              now,
              bounded,
              unitId,
            ),
          );
        } catch (error) {
          if (
            !(error instanceof AppError) ||
            (error.status !== 404 && error.status !== 422)
          )
            throw error;
          if (unitId) {
            try {
              batch.push(
                await this.generate(
                  studentId,
                  plan!.id,
                  kind,
                  card,
                  now,
                  bounded,
                ),
              );
            } catch (retryError) {
              if (
                !(retryError instanceof AppError) ||
                (retryError.status !== 404 && retryError.status !== 422)
              )
                throw retryError;
            }
          }
        }
      }
      if (batch.length) {
        this.saveQuestions(batch);
        return { question: this.questionView(batch[0]!) };
      }
    }
    return { done: "no-learnable-new-words" };
  }
  private async generate(
    studentId: string,
    planId: string | null,
    kind: "new" | "review" | "extra",
    card: Card,
    now: number,
    signal?: AbortSignal,
    unitId?: string,
  ): Promise<SavedQuestion> {
    let direction: SavedQuestion["direction"] =
      kind === "review"
        ? (["englishToChinese", "chineseToEnglish", "fillLetters"] as const)[
            Math.floor(Math.random() * 3)
          ]!
        : "englishToChinese";
    let hidden = direction === "fillLetters" ? hideLetters(card.word) : null;
    if (direction === "fillLetters" && !hidden)
      direction = Math.random() < 0.5 ? "englishToChinese" : "chineseToEnglish";
    const raw = await this.catalog.get(
      "api/vocabulary/question",
      {
        method: "POST",
        body: JSON.stringify({
          wordId: card.wordId,
          bookId: card.bookId,
          meaningId: card.meaningId,
          ...(unitId ? { unitId } : {}),
          chineseToEnglish: direction !== "englishToChinese",
          sameEntryKind: true,
        }),
      },
      signal,
    );
    const generated = z
      .object({
        word: z.string().min(1),
        wordId: z.string(),
        meaningId: z.string(),
        chineseToEnglish: z.boolean(),
        options: z
          .array(
            z.object({
              meaning: z.string().min(1),
              isCorrect: z.boolean(),
              wordId: z.string(),
              meaningId: z.string().nullable().optional(),
            }),
          )
          .min(2)
          .max(20),
      })
      .safeParse(raw);
    if (!generated.success)
      throw new AppError(
        503,
        "VOCAB_CATALOG_UNAVAILABLE",
        "词库题目格式不正确",
      );
    const correct = generated.data.options.filter((o) => o.isCorrect);
    if (
      correct.length !== 1 ||
      generated.data.wordId !== card.wordId ||
      generated.data.meaningId !== card.meaningId
    )
      throw new AppError(
        503,
        "VOCAB_CATALOG_UNAVAILABLE",
        "词库题目格式不正确",
      );
    if (direction === "fillLetters") hidden = hideLetters(correct[0]!.meaning);
    if (direction === "fillLetters" && !hidden)
      throw new AppError(
        503,
        "VOCAB_CATALOG_UNAVAILABLE",
        "词库拼写目标不匹配",
      );
    const options = generated.data.options.map((o) => ({
      id: randomUUID(),
      text: o.meaning,
    }));
    return {
      id: randomUUID(),
      studentId,
      planId,
      kind,
      direction,
      prompt: generated.data.word,
      options: direction === "fillLetters" ? [] : options,
      pattern: hidden?.pattern ?? null,
      hidden: hidden?.answers ?? null,
      correctOptionId:
        direction === "fillLetters"
          ? null
          : options[generated.data.options.findIndex((o) => o.isCorrect)]!.id,
      word: card.word,
      meaning: card.meaning,
      wordKey: card.wordKey,
      meaningKey: card.meaningKey,
      bookId: card.bookId,
      wordId: card.wordId,
      meaningId: card.meaningId,
      issuedAt: now,
      expiresAt: now + 30 * 60000,
      answeredAt: null,
      answer: null,
    };
  }
  private saveQuestions(questions: SavedQuestion[]) {
    this.ctx.transaction(() => {
      for (const q of questions)
        this.ctx.db
          .prepare(
            "INSERT INTO learning_vocabulary_questions VALUES(?,?,?,?,?,?,?,?)",
          )
          .run(
            q.id,
            q.studentId,
            q.planId,
            q.kind,
            q.issuedAt,
            null,
            q.expiresAt,
            JSON.stringify(q),
          );
    });
  }
  answer(
    studentId: string,
    id: string,
    input: {
      optionId?: string;
      unknown?: boolean;
      letters?: string[];
      elapsedMs?: number;
    },
    offset = 0,
  ): VocabularyAnswer {
    return this.ctx.transaction(() => {
      const q = this.question(studentId, id);
      const now = this.ctx.now();
      if (q.answeredAt === null && q.expiresAt < now)
        throw new AppError(410, "VOCAB_QUESTION_EXPIRED", "题目已过期");
      const unknown = input.unknown === true;
      if (q.direction === "fillLetters") {
        if (
          input.optionId !== undefined ||
          (unknown && input.letters !== undefined) ||
          (!unknown &&
            (!input.letters ||
              input.letters.length !== q.hidden!.length ||
              input.letters.some((l) => !/^\p{L}$/u.test(l))))
        )
          throw new AppError(
            400,
            "VOCAB_INVALID_ANSWER",
            "请填写每个空格中的一个字母",
          );
      } else if (
        input.letters !== undefined ||
        (unknown && input.optionId !== undefined) ||
        (!unknown && !q.options.some((o) => o.id === input.optionId))
      )
        throw new AppError(400, "VOCAB_INVALID_ANSWER", "请选择有效选项");
      if (q.answer) return q.answer;
      const correct =
        !unknown &&
        (q.direction === "fillLetters"
          ? input.letters!.every(
              (l, i) => l.toLowerCase() === q.hidden![i]!.toLowerCase(),
            )
          : input.optionId === q.correctOptionId);
      const elapsed = Math.max(now - q.issuedAt, input.elapsedMs ?? 0);
      const rating = correct
        ? elapsed > (q.direction === "fillLetters" ? 15000 : 8000)
          ? 2
          : 3
        : 1;
      const answer: VocabularyAnswer = {
        questionId: id,
        result: unknown ? "unknown" : correct ? "correct" : "wrong",
        rating,
        correctOptionId: q.correctOptionId,
        word: q.word,
        answeredAt: now,
      };
      q.answeredAt = now;
      q.answer = answer;
      const key = cardKey(q.wordKey, q.meaningKey);
      const oldRow = this.ctx.db
        .prepare(
          "SELECT data FROM learning_vocabulary_cards WHERE student_id=? AND card_key=?",
        )
        .get(studentId, key);
      const old = oldRow
        ? cardSchema.parse(JSON.parse(rowSchema.parse(oldRow).data))
        : null;
      const before: Card = old ?? {
        ...newCard(now),
        wordKey: q.wordKey,
        meaningKey: q.meaningKey,
        word: q.word,
        meaning: q.meaning,
        bookId: q.bookId,
        wordId: q.wordId,
        meaningId: q.meaningId,
        firstLearnedAt: now,
        firstLearnedPlanId: q.planId,
      };
      const updated = {
        ...before,
        ...schedule(before, rating, now),
        bookId: q.bookId,
        wordId: q.wordId,
        meaningId: q.meaningId,
      };
      this.ctx.db
        .prepare(
          "UPDATE learning_vocabulary_questions SET answered_at=?,data=? WHERE id=?",
        )
        .run(now, JSON.stringify(q), id);
      this.ctx.db
        .prepare(
          "INSERT INTO learning_vocabulary_attempts VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          id,
          studentId,
          key,
          q.direction,
          answer.result,
          now,
          JSON.stringify({
            ...answer,
            ...input,
            localDate: localDate(now, offset),
          }),
        );
      this.ctx.db
        .prepare(
          "INSERT INTO learning_vocabulary_cards VALUES(?,?,?,?) ON CONFLICT(student_id,card_key) DO UPDATE SET due=excluded.due,data=excluded.data",
        )
        .run(studentId, key, updated.due, JSON.stringify(updated));
      this.ctx.db
        .prepare("INSERT INTO learning_vocabulary_logs VALUES(?,?,?,?,?,?,?)")
        .run(
          randomUUID(),
          studentId,
          key,
          now,
          before.state,
          updated.state,
          JSON.stringify({ rating, before, after: updated }),
        );
      if (q.planId) {
        const plan = this.getPlan(q.planId);
        const date = localDate(now, offset);
        let day = this.readDay(plan.id, date);
        if (!day) {
          const cards = this.cards(studentId);
          day = {
            planId: plan.id,
            localDate: date,
            newWordsTarget: Math.min(
              plan.dailyNewWords,
              plan.scopeWords.filter((w) => !cards.some((c) => c.wordKey === w))
                .length + (old ? 0 : 1),
            ),
            learned: [],
            due: cards
              .filter(
                (c) =>
                  c.due <= now &&
                  plan.scopeKeys.includes(cardKey(c.wordKey, c.meaningKey)),
              )
              .map((c) => cardKey(c.wordKey, c.meaningKey)),
            reviewed: [],
            completedAt: null,
          };
          if (
            q.kind === "review" &&
            plan.scopeKeys.includes(key) &&
            !day.due.includes(key)
          )
            day.due.push(key);
        }
        if (!old && q.kind !== "review" && !day.learned.includes(q.wordKey))
          day.learned.push(q.wordKey);
        if (day.due.includes(key) && !day.reviewed.includes(key))
          day.reviewed.push(key);
        this.saveDay(day);
        const cards = this.cards(studentId);
        if (
          plan.status === "active" &&
          plan.scopeKeys.every((k) =>
            cards.some((c) => cardKey(c.wordKey, c.meaningKey) === k),
          )
        )
          this.savePlan(
            {
              ...plan,
              status: "completed",
              version: plan.version + 1,
              updatedAt: now,
            },
            null,
            "complete",
            plan,
          );
      }
      return answer;
    });
  }
  stats(id: string, offset = 0): VocabularyPlanStats {
    const plan = this.getPlan(id);
    const cards = this.cards(plan.studentId);
    const learned = new Set(
      cards
        .filter((c) =>
          plan.scopeKeys.includes(cardKey(c.wordKey, c.meaningKey)),
        )
        .map((c) => c.wordKey),
    );
    const days = this.ctx.db
      .prepare("SELECT data FROM learning_vocabulary_days WHERE plan_id=?")
      .all(id)
      .map((r) => daySchema.parse(JSON.parse(rowSchema.parse(r).data)));
    const end =
      plan.status === "active"
        ? localDate(this.ctx.now(), offset)
        : localDate(plan.updatedAt, offset);
    const elapsed = Math.max(
      1,
      Math.floor((Date.parse(end) - Date.parse(plan.startDate)) / 86400000) + 1,
    );
    const checkins = days.filter((d) => d.completedAt !== null).length;
    return {
      planId: id,
      studentId: plan.studentId,
      status: plan.status,
      totalWords: plan.totalWords,
      learnedWords: learned.size,
      learningProgress: plan.totalWords ? learned.size / plan.totalWords : 0,
      checkinDays: checkins,
      elapsedDays: elapsed,
      checkinRate: checkins / elapsed,
    };
  }
  overview(studentId: string) {
    const cards = this.cards(studentId);
    const stages = { new: 0, learning: 0, familiar: 0, mastered: 0 };
    const words = new Set<string>();
    for (const c of cards) {
      stages[memoryStage(c)]++;
      if (memoryStage(c) === "mastered") words.add(c.wordKey);
    }
    return {
      vocabularySize: words.size,
      stages,
      totalMeanings: cards.length,
      dueReviews: cards.filter((c) => c.due <= this.ctx.now()).length,
    };
  }
  history(studentId: string) {
    return this.ctx.db
      .prepare(
        "SELECT action,actor_type,at,before_data,after_data FROM learning_vocabulary_changes WHERE plan_id IN(SELECT id FROM learning_vocabulary_plans WHERE student_id=?) ORDER BY at DESC,id DESC LIMIT 200",
      )
      .all(studentId);
  }
  checkins(id: string) {
    return this.ctx.db
      .prepare(
        "SELECT data FROM learning_vocabulary_days WHERE plan_id=? ORDER BY local_date DESC LIMIT 366",
      )
      .all(id)
      .map((r) => daySchema.parse(JSON.parse(rowSchema.parse(r).data)));
  }
  errorProne(studentId: string) {
    const now = this.ctx.now();
    const start = now - 30 * 86400000;
    const cards = this.cards(studentId);
    const logs = this.ctx.db
      .prepare(
        "SELECT card_key,at,state_before,state_after FROM learning_vocabulary_logs WHERE student_id=? AND at<=? ORDER BY at,id",
      )
      .all(studentId, now);
    const attempts = this.ctx.db
      .prepare(
        "SELECT card_key,direction,result,at FROM learning_vocabulary_attempts WHERE student_id=? AND at<=? ORDER BY at,question_id",
      )
      .all(studentId, now);
    const logSchema = z.object({
      card_key: z.string(),
      at: z.number(),
      state_before: z.number().nullable(),
      state_after: z.number().nullable(),
    });
    const attemptSchema = z.object({
      card_key: z.string(),
      direction: z.string(),
      result: z.string(),
      at: z.number(),
    });
    const validLogs = logs.map((r) => logSchema.parse(r));
    const validAttempts = attempts.map((r) => attemptSchema.parse(r));
    const coverage = (key?: string) => {
      const selected = validLogs.filter((l) => !key || l.card_key === key);
      const invalid = selected.filter(
        (l) =>
          l.state_before === null ||
          l.state_after === null ||
          l.state_before < 0 ||
          l.state_before > 3 ||
          l.state_after < 1 ||
          l.state_after > 3,
      );
      const lastUnknown = invalid.length
        ? Math.max(...invalid.map((l) => l.at))
        : -Infinity;
      const first = selected.find(
        (l) =>
          l.at > lastUnknown &&
          l.state_before !== null &&
          l.state_after !== null &&
          l.state_after >= 1,
      );
      return {
        stateCoverageStart: first?.at ?? null,
        historyInsufficient:
          !first || first.at > start || invalid.some((l) => l.at >= start),
      };
    };
    const items = cards
      .filter((c) => memoryStage(c) !== "mastered")
      .map((c) => {
        const key = cardKey(c.wordKey, c.meaningKey);
        const aa = validAttempts.filter(
          (a) => a.card_key === key && a.at >= start,
        );
        const errors = aa.filter((a) => a.result !== "correct").length;
        const forgotten = validLogs.filter(
          (l) =>
            l.card_key === key &&
            l.at >= start &&
            l.state_before === 2 &&
            l.state_after === 3,
        ).length;
        const cover = coverage(key);
        const byDirection = [
          "englishToChinese",
          "chineseToEnglish",
          "fillLetters",
        ].map((direction) => {
          const selected = aa.filter((a) => a.direction === direction);
          return {
            direction,
            attempts: selected.length,
            errors: selected.filter((a) => a.result !== "correct").length,
          };
        });
        return {
          word: c.word,
          meaning: c.meaning,
          wordKey: c.wordKey,
          meaningKey: c.meaningKey,
          attempts: aa.length,
          errors,
          errorRate: aa.length ? errors / aa.length : 0,
          recordedForgetting: forgotten,
          totalForgetting: cover.historyInsufficient ? null : forgotten,
          ...cover,
          byDirection,
        };
      })
      .filter(
        (i) =>
          (i.attempts >= 3 && i.errorRate >= 0.4) || i.recordedForgetting >= 2,
      )
      .sort(
        (a, b) =>
          b.errorRate - a.errorRate ||
          b.errors - a.errors ||
          a.wordKey.localeCompare(b.wordKey) ||
          a.meaningKey.localeCompare(b.meaningKey),
      );
    return {
      windowStart: start,
      windowEnd: now,
      ...coverage(),
      attemptCoverageStart: validAttempts[0]?.at ?? null,
      items,
    };
  }
}
