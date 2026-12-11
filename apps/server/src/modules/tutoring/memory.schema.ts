import { z } from "zod";

// The learning pass states the same bounds in its prompt.
export const MAX_CONTENT_CHARS = 400;
export const MAX_SOURCE_QUOTE_CHARS = 200;
export const MAX_PLAN_OPERATIONS = 3;

const content = z.string().trim().min(1).max(MAX_CONTENT_CHARS);
const kind = z.enum(["fact", "inference"]);
const evidence = {
  sourceQuote: z.string().min(1).max(MAX_SOURCE_QUOTE_CHARS),
};
const target = { id: z.string().uuid(), version: z.number().int().positive() };
export const memoryEditSchema = z.object({
  content,
  kind,
  version: target.version,
});
export const memoryDeleteSchema = z.object({ version: target.version });
export const memoryPlanSchema = z
  .array(
    z.discriminatedUnion("action", [
      z.object({ action: z.literal("add"), content, kind, ...evidence }),
      z.object({
        action: z.literal("update"),
        ...target,
        content,
        kind,
        ...evidence,
      }),
      z.object({ action: z.literal("invalidate"), ...target, ...evidence }),
    ]),
  )
  .max(MAX_PLAN_OPERATIONS);
export type MemoryPlan = z.infer<typeof memoryPlanSchema>;
export type MemoryEdit = z.infer<typeof memoryEditSchema>;
export interface TutorMemory {
  id: string;
  content: string;
  kind: "fact" | "inference";
  provenance: "conversation" | "user-correction";
  sourceConversationId: string | null;
  sourcePosition: number | null;
  sourceQuote: string | null;
  version: number;
  updatedAt: string;
}
