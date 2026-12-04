import { z } from "zod";

export const SUBJECT_CODES_DESCRIPTION =
  "1 Chinese, 2 Mathematics, 3 English, 4 Physics, 5 Chemistry, 6 Biology, 7 History, 8 Geography, 9 Politics";

export const questionBoxSchema = z
  .object({
    x1: z.number().int().min(0).max(1000),
    y1: z.number().int().min(0).max(1000),
    x2: z.number().int().min(0).max(1000),
    y2: z.number().int().min(0).max(1000),
  })
  .strict()
  .refine(
    (box) => box.x1 < box.x2 && box.y1 < box.y2,
    "Invalid question region",
  );

export const questionAttemptSchema = z
  .object({
    position: z.number().int().min(0).max(79),
    quote: z.string().min(1).max(2000),
    assetId: z.uuid().optional(),
  })
  .strict();

export const questionAnnotationSchema = z
  .object({
    id: z.uuid(),
    subject: z
      .number()
      .int()
      .min(0)
      .max(9)
      .describe(
        `Subject codes: 0 unknown, ${SUBJECT_CODES_DESCRIPTION}. Use 0 when the subject cannot be established; do not invent a different numbering scheme.`,
      ),
    statement: z.string().min(1).max(4000),
    sourcePositions: z.array(z.number().int().min(0).max(79)).min(1).max(10),
    assetIds: z.array(z.uuid()).max(10),
    attempt: questionAttemptSchema.optional(),
    outcome: z.enum(["unknown", "incorrect", "correct"]),
    retractsMistake: z.boolean().optional(),
    evidence: z
      .string()
      .max(4000)
      .optional()
      .describe(
        "For an actual incorrect attempt, identify the specific worked step or missing concept shown by the student's quoted work and compare it with the supported answer. Describe this observed sticking point, not a psychological cause or a general weakness. Without actual work, describe uncertainty or general task evidence without attributing a gap to this student.",
      ),
    referenceAnswer: z.string().max(8000).optional(),
    knowledgePoints: z
      .array(z.string().min(1).max(100))
      .max(10)
      .describe(
        "Specific curriculum concepts relevant to this question. With an actual incorrect attempt, prioritize the concepts implicated by the sticking point in evidence; do not add a broad syllabus list. Without actual work these are question topic tags only, never a student weakness or mastery assessment.",
      ),
  })
  .strict()
  .refine(
    (question) =>
      question.outcome !== "incorrect" ||
      (!!question.attempt && !!question.evidence?.trim()),
    "An incorrect attempt needs evidence",
  )
  .refine(
    (question) =>
      !question.retractsMistake ||
      (question.outcome !== "incorrect" &&
        !!question.attempt &&
        !!question.evidence?.trim()),
    "Retracting a judgement needs the original attempt and evidence",
  );

export const questionMetaSchema = z
  .object({
    version: z.literal(1),
    status: z.enum(["prepared", "pending"]),
    problems: z.array(questionAnnotationSchema).max(10),
  })
  .strict();

export type QuestionBox = z.infer<typeof questionBoxSchema>;
export type QuestionAnnotation = z.infer<typeof questionAnnotationSchema>;
export type QuestionMeta = z.infer<typeof questionMetaSchema>;

export interface QuestionAsset {
  id: string;
  sourcePosition: number;
  box: QuestionBox;
  width: number;
  height: number;
  image: string;
}
