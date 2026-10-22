import {
  recognizeProblemRequestSchema,
  solveProblemRequestSchema,
} from "@ai-tutor/shared/schemas";
import { Hono } from "hono";
import { parseJsonBody } from "../../http/errors";
import type { ProblemService } from "./problem.service";

export function problemRoutes(problems: ProblemService): Hono {
  return new Hono()
    .post("/recognize", async (c) => {
      const { image, text } = await parseJsonBody(
        c,
        recognizeProblemRequestSchema,
      );
      return c.json(
        await problems.recognize(
          image ? { image } : { text: text! },
          c.req.raw.signal,
        ),
      );
    })
    .post("/solve", async (c) => {
      const request = await parseJsonBody(c, solveProblemRequestSchema);
      return c.json(await problems.solve(request, c.req.raw.signal));
    });
}
