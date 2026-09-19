import { solveProblemRequestSchema } from "@ai-tutor/shared/schemas";
import { Hono } from "hono";
import { parseJsonBody } from "../../http/errors";
import type { ProblemService } from "./problem.service";

export function problemRoutes(problems: ProblemService): Hono {
  return new Hono().post("/", async (c) => {
    const { image, text } = await parseJsonBody(c, solveProblemRequestSchema);
    return c.json(await problems.solve(image ? { image } : { text: text! }, c.req.raw.signal));
  });
}
