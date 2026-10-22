import { z } from "zod";
import type { Context } from "hono";
import type { LearningContext } from "../learning/learning.context";
import { learningRouter } from "../learning/learning.router";
import { AppError, parseJsonBody } from "../../http/errors";
import {
  VocabularyService,
  planInputSchema,
  planUpdateSchema,
} from "./vocabulary.service";
import type { VocabularyOptions } from "./lexarbor";
const versionSchema = z.object({ version: z.number().int().min(0) });
function query(c: Context) {
  const values = c.req.queries();
  if (Object.values(values).some((v) => v.length !== 1))
    throw new AppError(400, "INVALID_REQUEST", "查询参数不可重复");
  const raw = c.req.query();
  return z
    .object({
      studentId: z.string().min(1),
      timezoneOffset: z.coerce.number().int().min(-720).max(840).default(0),
    })
    .parse(raw);
}
export function createVocabularyRoutes(
  ctx: LearningContext,
  options: VocabularyOptions = {},
) {
  const app = learningRouter(ctx);
  const service = new VocabularyService(ctx, options);
  app.use("*", async (c, next) => {
    try {
      await next();
    } catch (error) {
      if (error instanceof z.ZodError)
        throw new AppError(400, "INVALID_REQUEST", "请求或词库数据格式不正确");
      throw error;
    }
  });
  app.get("/catalog/books", async (c) => {
    const q = query(c);
    service.authorize(ctx.actor(c), q.studentId);
    const data = z
      .object({
        books: z.array(
          z.object({
            id: z.string(),
            bookName: z.string(),
            description: z.string().nullable().optional(),
          }),
        ),
      })
      .parse(
        await service.catalog.get(
          "api/vocabulary-books/all",
          {},
          c.req.raw.signal,
        ),
      );
    return c.json(data.books);
  });
  app.get("/catalog/books/:bookId/units", async (c) => {
    const q = query(c);
    service.authorize(ctx.actor(c), q.studentId);
    const data = z
      .object({
        units: z.array(
          z.object({
            id: z.string(),
            number: z.number(),
            title: z.string().nullable().optional(),
            wordCount: z.number(),
            meaningCount: z.number(),
          }),
        ),
      })
      .parse(
        await service.catalog.get(
          `api/vocabulary-books/${encodeURIComponent(c.req.param("bookId"))}/units`,
          {},
          c.req.raw.signal,
        ),
      );
    return c.json(data.units);
  });
  app.get("/plans", (c) => {
    const q = query(c);
    service.authorize(ctx.actor(c), q.studentId);
    return c.json(service.plans(q.studentId));
  });
  app.post("/plans", async (c) => {
    const input = await parseJsonBody(c, planInputSchema);
    return c.json(
      await service.createPlan(
        ctx.actor(c),
        input,
        undefined,
        c.req.raw.signal,
      ),
      201,
    );
  });
  app.get("/plans/:id", (c) => {
    const plan = service.getPlan(c.req.param("id"));
    service.authorize(ctx.actor(c), plan.studentId);
    return c.json(plan);
  });
  app.patch("/plans/:id", async (c) =>
    c.json(
      await service.updatePlan(
        ctx.actor(c),
        c.req.param("id"),
        await parseJsonBody(c, planUpdateSchema),
        c.req.raw.signal,
      ),
    ),
  );
  app.post("/plans/:id/end", async (c) =>
    c.json(
      service.endPlan(
        ctx.actor(c),
        c.req.param("id"),
        (await parseJsonBody(c, versionSchema)).version,
      ),
    ),
  );
  app.post("/plans/:id/release", async (c) =>
    c.json(
      service.releasePlan(
        ctx.actor(c),
        c.req.param("id"),
        (await parseJsonBody(c, versionSchema)).version,
      ),
    ),
  );
  app.get("/plans/:id/stats", (c) => {
    const plan = service.getPlan(c.req.param("id"));
    service.authorize(ctx.actor(c), plan.studentId);
    const offset = z.coerce
      .number()
      .int()
      .min(-720)
      .max(840)
      .default(0)
      .parse(c.req.query("timezoneOffset"));
    return c.json(service.stats(plan.id, offset));
  });
  app.get("/plans/:id/checkins", (c) => {
    const plan = service.getPlan(c.req.param("id"));
    service.authorize(ctx.actor(c), plan.studentId);
    return c.json(service.checkins(plan.id));
  });
  app.get("/today", async (c) => {
    const q = query(c);
    service.authorize(ctx.actor(c), q.studentId);
    return c.json(
      await service.today(q.studentId, q.timezoneOffset, c.req.raw.signal),
    );
  });
  app.get("/free-reviews", (c) => {
    const q = query(c);
    service.authorize(ctx.actor(c), q.studentId);
    if (service.active(q.studentId))
      throw new AppError(409, "VOCAB_ACTIVE_EXISTS", "学生有进行中计划");
    return c.json({
      studentId: q.studentId,
      allDueReviews: service
        .cards(q.studentId)
        .filter((card) => card.due <= ctx.now()).length,
    });
  });
  app.get("/questions/next", async (c) => {
    const q = query(c);
    service.authorize(ctx.actor(c), q.studentId);
    const kind = z
      .enum(["new", "review", "extra"])
      .default("new")
      .parse(c.req.query("kind"));
    const free = c.req.query("free") === "true";
    return c.json(
      await service.next(
        q.studentId,
        kind,
        q.timezoneOffset,
        free,
        c.req.raw.signal,
      ),
    );
  });
  app.post("/questions/:id/answer", async (c) => {
    const input = await parseJsonBody(
      c,
      z.object({
        studentId: z.string().min(1),
        optionId: z.string().optional(),
        unknown: z.boolean().optional(),
        letters: z.array(z.string()).optional(),
        elapsedMs: z.number().int().min(0).max(86400000).optional(),
        timezoneOffset: z.number().int().min(-720).max(840).default(0),
      }),
    );
    service.authorize(ctx.actor(c), input.studentId);
    return c.json(
      service.answer(
        input.studentId,
        c.req.param("id"),
        input,
        input.timezoneOffset,
      ),
    );
  });
  app.get("/questions/:id/audio", async (c) => {
    const q = query(c);
    service.authorize(ctx.actor(c), q.studentId);
    const locale = z.enum(["en-GB", "en-US"]).parse(c.req.query("locale"));
    const saved = service.question(q.studentId, c.req.param("id"));
    if (saved.direction !== "englishToChinese" && saved.answeredAt === null)
      throw new AppError(409, "VOCAB_AUDIO_LOCKED", "作答后才能播放发音");
    let raw: unknown;
    try {
      raw = await service.catalog.get(
        `api/vocabulary/${encodeURIComponent(saved.wordId)}/audio?bookId=${encodeURIComponent(saved.bookId)}&meaningId=${encodeURIComponent(saved.meaningId)}&locale=${locale}`,
        {},
        c.req.raw.signal,
      );
    } catch (error) {
      if (error instanceof AppError && error.status === 404)
        return c.json({
          locale,
          status: "missing",
          url: null,
          expiresAt: null,
        });
      throw new AppError(503, "VOCAB_AUDIO_UNAVAILABLE", "发音暂不可用");
    }
    const parsed = z
      .object({
        items: z
          .array(
            z.object({
              locale: z.literal(locale),
              status: z.enum(["ready", "stale", "missing"]),
              url: z.string().nullable(),
              expiresAt: z.string().nullable(),
            }),
          )
          .length(1),
      })
      .safeParse(raw);
    if (!parsed.success)
      throw new AppError(503, "VOCAB_AUDIO_UNAVAILABLE", "发音暂不可用");
    const audio = parsed.data.items[0]!;
    if (audio.status === "missing") {
      if (audio.url !== null || audio.expiresAt !== null)
        throw new AppError(503, "VOCAB_AUDIO_UNAVAILABLE", "发音暂不可用");
    } else if (
      !audio.url ||
      !/^https?:\/\//.test(audio.url) ||
      !audio.expiresAt ||
      !/(Z|\+00:00)$/.test(audio.expiresAt) ||
      !Number.isFinite(Date.parse(audio.expiresAt))
    )
      throw new AppError(503, "VOCAB_AUDIO_UNAVAILABLE", "发音暂不可用");
    return c.json(audio);
  });
  app.get("/overview", (c) => {
    const q = query(c);
    service.authorize(ctx.actor(c), q.studentId);
    return c.json(service.overview(q.studentId));
  });
  app.get("/error-prone", (c) => {
    const q = query(c);
    service.authorize(ctx.actor(c), q.studentId);
    return c.json(service.errorProne(q.studentId));
  });
  app.get("/history", (c) => {
    const q = query(c);
    service.authorize(ctx.actor(c), q.studentId);
    return c.json(service.history(q.studentId));
  });
  return app;
}
