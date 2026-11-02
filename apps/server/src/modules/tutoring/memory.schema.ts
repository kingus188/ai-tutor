import { z } from "zod";

const content = z.string().trim().min(1).max(400);
const kind = z.enum(["fact", "inference"]);
const evidence = { sourceQuote: z.string().min(1).max(200) };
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
  .max(3);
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
