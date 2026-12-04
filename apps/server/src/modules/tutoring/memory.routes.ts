import { Hono } from "hono";
import { z } from "zod";
import { AppError, parseJsonBody } from "../../http/errors";
import { agentOwner } from "./agent-owner";
import type { MemoryRepository } from "./memory.repository";
import { memoryDeleteSchema, memoryEditSchema } from "./memory.schema";

export function memoryRoutes(repository: MemoryRepository): Hono {
  const memoryId = (value: string) => {
    if (!z.string().uuid().safeParse(value).success)
      throw new AppError(400, "INVALID_REQUEST", "记忆标识无效");
    return value;
  };
  const router = new Hono();
  router.get("/", async (c) =>
    c.json(await repository.list(agentOwner(c, true))),
  );
  router.put("/:id", async (c) => {
    const owner = agentOwner(c, true);
    const id = memoryId(c.req.param("id"));
    return c.json(
      await repository.correct(
        owner,
        id,
        await parseJsonBody(c, memoryEditSchema),
      ),
    );
  });
  router.delete("/:id", async (c) => {
    const owner = agentOwner(c, true);
    const id = memoryId(c.req.param("id"));
    const { version } = await parseJsonBody(c, memoryDeleteSchema);
    await repository.remove(owner, id, version);
    return c.json({ ok: true });
  });
  return router;
}
