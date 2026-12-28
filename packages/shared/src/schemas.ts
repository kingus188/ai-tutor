// 请求校验规则，只给后端用。前端只引用这里推导出的类型，避免把 zod 打进前端包。
import { z } from "zod";
import { CHAT_IMAGE_MAX_CHARS, MESSAGE_MAX_CHARS } from "./constants";
import { answerModes } from "./llm-admin";

// 校验失败的提示会直接展示给学生，统一用中文
z.config(z.locales.zhCN());

// 单图传输上限包含 data URL 前缀和 Base64；不代表像素或视觉 token 上限。
const IMAGE_DATA_URL_MAX_CHARS = 6_000_000;
const CONVERSATION_MAX_MESSAGES = 80;
// 老师回复的长度上限。
const ASSISTANT_MESSAGE_MAX_CHARS = 20_000;
// 本轮可一次发送的用户消息条数上限。
const TURN_SIZE_MAX = 9;
// 学生背景字段的长度上限。
const GRADE_MAX = 12;
const GRADE_NAME_MAX_CHARS = 40;
const DISPLAY_NAME_MAX_CHARS = 100;
// 单张聊天图片解码后的字节上限。
const CHAT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export const imageDataUrlSchema = z
  .string()
  .max(IMAGE_DATA_URL_MAX_CHARS, "图片太大了，请重新拍一张")
  .regex(
    /^data:image\/(jpeg|png|webp);base64,/,
    "仅支持 JPG、PNG、WebP 格式的图片",
  );

// 可选：指定只用某个模型（管理后台里已启用的 id），不指定时按默认模型并自动切换备用
const modelIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "模型 id 格式不正确")
  .optional();

// 第一步：识别题目。拍照或打字二选一
export const recognizeProblemRequestSchema = z
  .object({
    image: imageDataUrlSchema.optional(),
    text: z
      .string()
      .trim()
      .max(MESSAGE_MAX_CHARS, `题目不能超过 ${MESSAGE_MAX_CHARS} 字`)
      .optional(),
    model: modelIdSchema,
  })
  .refine(
    (v) => Boolean(v.image) !== Boolean(v.text),
    "请拍一道题，或者直接输入题目",
  );
export type RecognizeProblemRequest = z.infer<
  typeof recognizeProblemRequestSchema
>;

// 识别出的题目含 LaTeX 和图形描述，比学生输入的原文长
const QUESTION_MAX_CHARS = 4000;

// 第二步：解题。题目来自第一步的识别结果；拍照提问时带上原图，图形题以原图为准
export const solveProblemRequestSchema = z.object({
  subject: z.string().max(20),
  question: z
    .string()
    .trim()
    .min(1, "缺少题目")
    .max(QUESTION_MAX_CHARS, "题目太长了"),
  image: imageDataUrlSchema.optional(),
  model: modelIdSchema,
});
export type SolveProblemRequest = z.infer<typeof solveProblemRequestSchema>;

// 完整解答可能较长，历史中的老师回复使用更大的上限。
const BASE64 =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
export const chatImageSchema = z
  .string()
  .max(CHAT_IMAGE_MAX_CHARS)
  .regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/)
  .refine((value) => {
    const start = value.indexOf(",") + 1;
    let end = value.length;
    while (end > start && value[end - 1] === "=") end--;
    const chars = end - start;
    return (
      chars % 4 !== 1 && Math.floor((chars * 3) / 4) <= CHAT_IMAGE_MAX_BYTES
    );
  }, "聊天图片超过单张限制或编码无效");

/**
 * Whether base64 image data is canonical: the unused low bits of its last character
 * are zero, so its bytes encode back to the same text. Required of new uploads, which
 * are stored as bytes; earlier history may predate the rule.
 */
export function isCanonicalImage(value: string) {
  const start = value.indexOf(",") + 1;
  let end = value.length;
  while (end > start && value[end - 1] === "=") end--;
  const chars = end - start;
  const last = BASE64.indexOf(value[end - 1] ?? "A");
  const unused = chars % 4 === 2 ? 0b1111 : chars % 4 === 3 ? 0b11 : 0;
  return (last & unused) === 0;
}
// U+0000 cannot be stored (PostgreSQL text); history is stored and compared with U+FFFD.
const withoutNul = (value: string) => value.replaceAll("\u0000", "\uFFFD");
export const chatMessageSchema = z.discriminatedUnion("role", [
  z.object({
    role: z.literal("user"),
    content: z
      .string()
      .max(MESSAGE_MAX_CHARS, `单条消息不能超过 ${MESSAGE_MAX_CHARS} 字`)
      .transform(withoutNul),
    image: chatImageSchema.optional(),
  }),
  z.object({
    role: z.literal("assistant"),
    content: z
      .string()
      .max(ASSISTANT_MESSAGE_MAX_CHARS, "老师回复太长了，请开启新对话")
      .transform(withoutNul),
    image: chatImageSchema.optional(),
  }),
]);
export type ChatMessage = z.infer<typeof chatMessageSchema>;

export const studentContextSchema = z.object({
  grade: z.number().int().min(0).max(GRADE_MAX).optional(),
  gradeName: z.string().max(GRADE_NAME_MAX_CHARS).optional(),
  displayName: z.string().max(DISPLAY_NAME_MAX_CHARS).optional(),
});
export type StudentContext = z.infer<typeof studentContextSchema>;

export const tutoringChatRequestSchema = z
  .object({
    // Saved sessions require the trusted caller's owner header as well as this id.
    conversationId: z.string().uuid("对话 ID 格式不正确").optional(),
    studentContext: studentContextSchema.optional(),
    messages: z
      .array(chatMessageSchema)
      .min(1, "消息不能为空")
      .max(CONVERSATION_MAX_MESSAGES, "这道题聊得太久了，请换一道题重新开始"),
    turnSize: z.number().int().min(1).max(TURN_SIZE_MAX).optional(),
    // true 时改为 NDJSON 事件流，额外返回上游模型的思考过程；默认仍是纯文本
    reasoning: z.boolean().optional(),
    model: modelIdSchema,
    // 单轮回答模式，只用于无状态调用。思考深度由服务端按模式决定
    answerMode: z.enum(answerModes).optional(),
    // 复核时由会话的持有方提供被复核的原回答；messages 以原题结尾
    reviewedAnswer: z
      .string()
      .max(ASSISTANT_MESSAGE_MAX_CHARS, "老师回复太长了，请开启新对话")
      .transform(withoutNul)
      .refine((value) => value.trim().length > 0, "缺少要复核的回答")
      .optional(),
  })
  .refine(
    (request) =>
      (request.answerMode === "review") ===
        (request.reviewedAnswer !== undefined) &&
      (request.answerMode === undefined ||
        request.messages.at(-1)?.role === "user"),
    "回答模式与请求内容不一致",
  )
  .refine(
    (request) =>
      request.turnSize === undefined ||
      (request.turnSize <= request.messages.length &&
        request.messages
          .slice(-request.turnSize)
          .every((message) => message.role === "user")),
    `本轮仅支持 1 至 ${TURN_SIZE_MAX} 条用户消息`,
  );
export type TutoringChatRequest = z.infer<typeof tutoringChatRequestSchema>;
