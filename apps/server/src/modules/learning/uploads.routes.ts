import { z } from "zod";
import { AppError, parseJsonBody } from "../../http/errors";
import { learningRouter } from "./learning.router";
import type { LearningContext } from "./learning.context";
import { UploadService } from "./uploads.service";

const classification = z.enum(["mistake", "homework"]);
const subject = z.string().min(1).max(40);
const images = z.array(z.string().max(7_000_100)).min(1).max(20);
const empty = z.object({}).strict();

export function createUploadRoutes(ctx: LearningContext) {
  const service = new UploadService(ctx);
  const routes = learningRouter(ctx);
  routes.get("/", (c) => {
    const studentId = c.req.query("studentId");
    if (!studentId || studentId.length > 100)
      throw new AppError(400, "STUDENT_REQUIRED", "请选择学生");
    return c.json(service.list(ctx.actor(c), studentId));
  });
  routes.post("/", async (c) =>
    c.json(
      service.create(
        ctx.actor(c),
        await parseJsonBody(
          c,
          z
            .object({
              studentId: z.string().min(1).max(100),
              subject,
              classification,
              images,
              comments: z.string().max(2000).optional(),
            })
            .strict(),
        ),
      ),
      201,
    ),
  );
  routes.get("/snapshots/:snapshotId", (c) =>
    c.json(service.getSnapshot(ctx.actor(c), c.req.param("snapshotId"))),
  );
  routes.get("/:id", (c) =>
    c.json(service.get(ctx.actor(c), c.req.param("id"))),
  );
  routes.post("/:id/classify", async (c) =>
    c.json(
      service.classify(
        ctx.actor(c),
        c.req.param("id"),
        await parseJsonBody(c, z.object({ classification, subject }).strict()),
      ),
    ),
  );
  routes.post("/:id/append", async (c) => {
    const body = await parseJsonBody(c, z.object({ images }).strict());
    return c.json(service.append(ctx.actor(c), c.req.param("id"), body.images));
  });
  routes.put("/:id/images/:imageId", async (c) => {
    const body = await parseJsonBody(
      c,
      z.object({ image: z.string().max(7_000_100) }).strict(),
    );
    return c.json(
      service.replaceImage(
        ctx.actor(c),
        c.req.param("id"),
        c.req.param("imageId"),
        body.image,
      ),
    );
  });
  routes.post("/:id/reset", async (c) => {
    await parseJsonBody(c, empty);
    return c.json(service.reset(ctx.actor(c), c.req.param("id")));
  });
  routes.delete("/:id", async (c) => {
    await parseJsonBody(c, empty);
    service.remove(ctx.actor(c), c.req.param("id"));
    return c.json({ ok: true });
  });
  routes.delete("/:id/images/:imageId", async (c) => {
    await parseJsonBody(c, empty);
    service.remove(ctx.actor(c), c.req.param("id"), c.req.param("imageId"));
    return c.json({ ok: true });
  });
  routes.post("/:id/snapshots", async (c) => {
    const body = await parseJsonBody(
      c,
      z.object({ revision: z.string().min(1).max(100) }).strict(),
    );
    return c.json(
      service.snapshot(ctx.actor(c), c.req.param("id"), body.revision),
      201,
    );
  });
  routes.post("/:id/snapshots/:snapshotId/consume", async (c) => {
    const body = await parseJsonBody(
      c,
      z.object({ revision: z.string().min(1).max(100) }).strict(),
    );
    return c.json(
      service.consume(
        ctx.actor(c),
        c.req.param("id"),
        c.req.param("snapshotId"),
        body.revision,
      ),
    );
  });
  return routes;
}
