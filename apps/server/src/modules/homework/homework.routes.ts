import type { Hono } from "hono";
import { z } from "zod";
import { parseJsonBody } from "../../http/errors";
import type { LearningContext } from "../learning/learning.context";
import { learningRouter } from "../learning/learning.router";
import { HomeworkService } from "./homework.service";

const uploads = z.array(z.string().min(1)).max(9).optional();
const title = z.string().max(200).optional();
const assignmentInstructions = z.string().max(2000).optional();
const deadline = z.string().datetime({ offset: true }).nullable().optional();
export function createHomeworkRoutes(ctx: LearningContext): Hono {
  const app = learningRouter(ctx),
    service = new HomeworkService(ctx);
  app.get("/", (c) =>
    c.json(
      service.list(ctx.actor(c), c.req.query("studentId") ?? "", {
        subject: c.req.query("subject"),
        status: c.req.query("status"),
        homeworkType: c.req.query("homeworkType"),
      }),
    ),
  );
  app.post("/", async (c) =>
    c.json(
      service.create(
        ctx.actor(c),
        await parseJsonBody(
          c,
          z.object({
            studentIds: z.array(z.string().min(1)).min(1).max(100),
            subject: z.string().min(1).max(80),
            title,
            assignmentInstructions,
            homeworkType: z.enum(["Normal", "PeriodicCheckIn"]).optional(),
            gradingType: z
              .enum(["Points", "Percentage", "CommentOnly"])
              .optional(),
            maxScore: z.number().optional(),
            deadline,
            startDate: z.string().optional(),
            periodDays: z.number().int().optional(),
            uploadIds: uploads,
          }),
        ),
      ),
      201,
    ),
  );
  app.post("/vocabulary-plan", async (c) =>
    c.json(
      service.assignPlans(
        ctx.actor(c),
        await parseJsonBody(
          c,
          z.object({
            operationId: z.string().min(1).max(200),
            title,
            assignmentInstructions,
            items: z
              .array(
                z.object({
                  studentId: z.string().min(1),
                  planId: z.string().min(1),
                }),
              )
              .min(1)
              .max(100),
          }),
        ),
      ),
      201,
    ),
  );
  app.get("/by-plan", (c) =>
    c.json(
      service.byPlans(
        ctx.actor(c),
        (c.req.query("planIds") ?? "").split(",").filter(Boolean),
      ),
    ),
  );
  app.get("/:id", (c) => c.json(service.get(ctx.actor(c), c.req.param("id"))));
  app.put("/:id", async (c) =>
    c.json(
      service.update(
        ctx.actor(c),
        c.req.param("id"),
        await parseJsonBody(
          c,
          z.object({
            title,
            assignmentInstructions,
            deadline,
            subject: z.string().min(1).max(80).optional(),
          }),
        ),
      ),
    ),
  );
  app.delete("/:id", (c) => {
    service.delete(ctx.actor(c), c.req.param("id"));
    return c.body(null, 204);
  });
  app.post("/:id/submit", async (c) =>
    c.json(
      service.submit(
        ctx.actor(c),
        c.req.param("id"),
        await parseJsonBody(
          c,
          z.object({
            uploadIds: uploads,
            comments: z.string().max(2000).optional(),
          }),
        ),
      ),
    ),
  );
  app.post("/:id/review", async (c) =>
    c.json(
      service.review(
        ctx.actor(c),
        c.req.param("id"),
        await parseJsonBody(
          c,
          z.object({
            gradeValue: z.number().nullable().optional(),
            reviewComments: z.string().max(2000).optional(),
          }),
        ),
      ),
    ),
  );
  app.get("/:id/annotations", (c) =>
    c.json(service.get(ctx.actor(c), c.req.param("id")).annotations),
  );
  app.post("/:id/annotations", async (c) =>
    c.json(
      service.annotate(
        ctx.actor(c),
        c.req.param("id"),
        await parseJsonBody(
          c,
          z.object({
            sourceImageId: z.string().min(1),
            documentJson: z.string().min(1).max(1000000),
            baseEditToken: z.string().nullable().optional(),
          }),
        ),
      ),
    ),
  );
  app.get("/:id/process-history", (c) =>
    c.json(service.history(ctx.actor(c), c.req.param("id"))),
  );
  app.get("/:id/calendar", (c) =>
    c.json(service.calendar(ctx.actor(c), c.req.param("id"))),
  );
  app.get("/:id/progress", (c) =>
    c.json(service.progress(ctx.actor(c), c.req.param("id"))),
  );
  app.post("/:id/daily-submit", async (c) =>
    c.json(
      service.dailySubmit(
        ctx.actor(c),
        c.req.param("id"),
        await parseJsonBody(
          c,
          z.object({
            uploadIds: z.array(z.string().min(1)).min(1).max(9),
            subDate: z.string(),
            timezoneOffsetMinutes: z
              .number()
              .int()
              .min(-720)
              .max(840)
              .optional(),
          }),
        ),
      ),
    ),
  );
  return app;
}
