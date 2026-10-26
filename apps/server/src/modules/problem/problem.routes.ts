import {
  recognizeProblemRequestSchema,
  solveProblemRequestSchema,
} from "@ai-tutor/shared/schemas";
import { Hono } from "hono";
import { parseJsonBody } from "../../http/errors";
import { authenticatedRouter } from "../auth/auth.routes";
import type { AuthService } from "../auth/auth.service";
import type { ProblemService } from "./problem.service";

export function problemRoutes(
  problems: ProblemService,
  auth?: AuthService,
): Hono {
  return authenticatedRouter(auth)
    .post("/recognize", async (c) => {
      const { image, text, model } = await parseJsonBody(
        c,
        recognizeProblemRequestSchema,
      );
      return c.json(
        await problems.recognize(
          image ? { image, model } : { text: text!, model },
          c.req.raw.signal,
        ),
      );
    })
    .post("/solve", async (c) => {
      const request = await parseJsonBody(c, solveProblemRequestSchema);
      return c.json(await problems.solve(request, c.req.raw.signal));
    });
}
