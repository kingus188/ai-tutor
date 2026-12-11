import { z } from "zod";

export const SUBJECT_CODES_DESCRIPTION =
  "1 Chinese, 2 Mathematics, 3 English, 4 Physics, 5 Chemistry, 6 Biology, 7 History, 8 Geography, 9 Politics";

// The crop boxes address the image in a normalized 0-1000 space on both axes.
const BOX_COORDINATE_MAX = 1000;
// Message positions are zero-based indexes into the conversation's messages.
const MESSAGE_POSITION_MAX = 79;
const QUOTE_MAX_CHARS = 2000;
const SUBJECT_CODE_MAX = 9;
const STATEMENT_MAX_CHARS = 4000;
const EVIDENCE_MAX_CHARS = 4000;
const REFERENCE_ANSWER_MAX_CHARS = 8000;
const SOURCE_POSITIONS_MAX = 10;
const ASSET_IDS_MAX = 10;
const KNOWLEDGE_POINTS_MAX = 10;
const KNOWLEDGE_POINT_MAX_CHARS = 100;
const PROBLEMS_MAX = 10;

export const questionBoxSchema = z
  .object({
    x1: z.number().int().min(0).max(BOX_COORDINATE_MAX),
    y1: z.number().int().min(0).max(BOX_COORDINATE_MAX),
    x2: z.number().int().min(0).max(BOX_COORDINATE_MAX),
    y2: z.number().int().min(0).max(BOX_COORDINATE_MAX),
  })
  .strict()
  .refine(
    (box) => box.x1 < box.x2 && box.y1 < box.y2,
    "Invalid question region",
  );

export const questionAttemptSchema = z
  .object({
    position: z.number().int().min(0).max(MESSAGE_POSITION_MAX),
    quote: z.string().min(1).max(QUOTE_MAX_CHARS),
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
      .max(SUBJECT_CODE_MAX)
      .describe(
        `Subject codes: 0 unknown, ${SUBJECT_CODES_DESCRIPTION}. Use 0 when the subject cannot be established; do not invent a different numbering scheme.`,
      ),
    statement: z.string().min(1).max(STATEMENT_MAX_CHARS),
    sourcePositions: z
      .array(z.number().int().min(0).max(MESSAGE_POSITION_MAX))
      .min(1)
      .max(SOURCE_POSITIONS_MAX),
    assetIds: z.array(z.uuid()).max(ASSET_IDS_MAX),
    attempt: questionAttemptSchema.optional(),
    outcome: z.enum(["unknown", "incorrect", "correct"]),
    retractsMistake: z.boolean().optional(),
    evidence: z
      .string()
      .max(EVIDENCE_MAX_CHARS)
      .optional()
      .describe(
        "For an actual incorrect attempt, identify the specific worked step or missing concept shown by the student's quoted work and compare it with the supported answer. Describe this observed sticking point, not a psychological cause or a general weakness. Without actual work, describe uncertainty or general task evidence without attributing a gap to this student.",
      ),
    referenceAnswer: z.string().max(REFERENCE_ANSWER_MAX_CHARS).optional(),
    knowledgePoints: z
      .array(z.string().min(1).max(KNOWLEDGE_POINT_MAX_CHARS))
      .max(KNOWLEDGE_POINTS_MAX)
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
    problems: z.array(questionAnnotationSchema).max(PROBLEMS_MAX),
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
