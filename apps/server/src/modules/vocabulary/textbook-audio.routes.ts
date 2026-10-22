import { z } from "zod";
import type { LearningContext } from "../learning/learning.context";
import { learningRouter } from "../learning/learning.router";
import { AppError } from "../../http/errors";
import { LexarborClient, type VocabularyOptions } from "./lexarbor";
const trackSchema = z.object({
  id: z.string().trim().min(1),
  bookId: z.string().min(1),
  unitId: z.string().min(1),
  title: z.string().trim().min(1),
  displayOrder: z.number().int().min(0),
  durationSeconds: z.number().finite().positive(),
  version: z.string().trim().min(1),
});
export function createTextbookAudioRoutes(
  ctx: LearningContext,
  options: VocabularyOptions = {},
) {
  const app = learningRouter(ctx);
  const client = new LexarborClient(options);
  app.get("/books", async (c) => {
    const studentId = z.string().min(1).parse(c.req.query("studentId"));
    ctx.requireStudent(ctx.actor(c), studentId);
    const result = z
      .object({
        books: z.array(
          z.object({
            id: z.string(),
            bookName: z.string(),
            description: z.string().nullable().optional(),
          }),
        ),
      })
      .safeParse(
        await client.get("api/vocabulary-books/all", {}, c.req.raw.signal),
      );
    if (!result.success)
      throw new AppError(503, "TEXTBOOK_AUDIO_UNAVAILABLE", "教材目录暂不可用");
    return c.json(result.data.books);
  });
  app.get("/books/:bookId/units", async (c) => {
    const studentId = z.string().min(1).parse(c.req.query("studentId"));
    ctx.requireStudent(ctx.actor(c), studentId);
    const result = z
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
      .safeParse(
        await client.get(
          `api/vocabulary-books/${encodeURIComponent(c.req.param("bookId"))}/units`,
          {},
          c.req.raw.signal,
        ),
      );
    if (!result.success)
      throw new AppError(503, "TEXTBOOK_AUDIO_UNAVAILABLE", "教材目录暂不可用");
    return c.json(result.data.units);
  });
  app.get(
    "/books/:bookId/units/:unitId/tracks/:trackId/playback",
    async (c) => {
      const input = z
        .object({
          studentId: z.string().min(1),
          page: z.coerce.number().int().min(1).optional(),
          size: z.coerce.number().int().min(1).max(100).optional(),
        })
        .safeParse(c.req.query());
      if (
        !input.success ||
        Object.values(c.req.queries()).some((v) => v.length !== 1)
      )
        throw new AppError(
          400,
          "TEXTBOOK_AUDIO_INVALID_REQUEST",
          "录音请求格式不正确",
        );
      ctx.requireStudent(ctx.actor(c), input.data.studentId);
      const { bookId, unitId, trackId } = c.req.param();
      if (!bookId.trim() || !unitId.trim() || !trackId.trim())
        throw new AppError(
          400,
          "TEXTBOOK_AUDIO_INVALID_REQUEST",
          "录音请求格式不正确",
        );
      const raw = await client.get(
        `api/vocabulary-books/${encodeURIComponent(bookId.trim())}/units/${encodeURIComponent(unitId.trim())}/audio-tracks/${encodeURIComponent(trackId.trim())}/playback`,
        {},
        c.req.raw.signal,
      );
      const result = z
        .object({
          trackId: z.literal(trackId.trim()),
          url: z
            .string()
            .url()
            .refine((s) => /^https?:\/\//.test(s)),
          expiresAt: z
            .string()
            .refine(
              (s) => /(Z|\+00:00)$/.test(s) && Number.isFinite(Date.parse(s)),
            ),
        })
        .safeParse(raw);
      if (!result.success)
        throw new AppError(
          503,
          "TEXTBOOK_AUDIO_UNAVAILABLE",
          "教材录音暂不可用",
        );
      return c.json(result.data);
    },
  );
  app.get("/books/:bookId/units/:unitId/tracks", async (c) => {
    const input = z
      .object({
        studentId: z.string().min(1),
        page: z.coerce.number().int().min(1).default(1),
        size: z.coerce.number().int().min(1).max(100).default(20),
      })
      .safeParse(c.req.query());
    if (
      !input.success ||
      Object.values(c.req.queries()).some((v) => v.length !== 1)
    )
      throw new AppError(
        400,
        "TEXTBOOK_AUDIO_INVALID_REQUEST",
        "录音请求格式不正确",
      );
    ctx.requireStudent(ctx.actor(c), input.data.studentId);
    const { bookId, unitId } = c.req.param();
    if (!bookId.trim() || !unitId.trim())
      throw new AppError(
        400,
        "TEXTBOOK_AUDIO_INVALID_REQUEST",
        "录音请求格式不正确",
      );
    const { page, size } = input.data;
    const raw = await client.get(
      `api/vocabulary-books/${encodeURIComponent(bookId.trim())}/units/${encodeURIComponent(unitId.trim())}/audio-tracks?page=${page}&size=${size}`,
      {},
      c.req.raw.signal,
    );
    const result = z
      .object({
        items: z.array(trackSchema),
        totalCount: z.number().int().min(0),
        totalPage: z.number().int().min(0),
      })
      .safeParse(raw);
    if (!result.success)
      throw new AppError(503, "TEXTBOOK_AUDIO_UNAVAILABLE", "教材录音暂不可用");
    const data = result.data;
    const expected = Math.max(
      0,
      Math.min(size, data.totalCount - (page - 1) * size),
    );
    if (
      data.totalPage !== Math.ceil(data.totalCount / size) ||
      data.items.length !== expected ||
      data.items.some(
        (t) => t.bookId !== bookId.trim() || t.unitId !== unitId.trim(),
      )
    )
      throw new AppError(503, "TEXTBOOK_AUDIO_UNAVAILABLE", "教材录音暂不可用");
    return c.json(data);
  });
  return app;
}
