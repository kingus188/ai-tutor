// 请求校验规则，只给后端用。前端只引用这里推导出的类型，避免把 zod 打进前端包。
import { z } from "zod";

// 校验失败的提示会直接展示给学生，统一用中文
z.config(z.locales.zhCN());

// 前端把照片压缩到 1600px 以内，正常只有几百 KB，这个上限只用来挡住异常请求
const IMAGE_DATA_URL_MAX_CHARS = 6_000_000;
const MESSAGE_MAX_CHARS = 2000;
const CONVERSATION_MAX_MESSAGES = 80;

export const imageDataUrlSchema = z
  .string()
  .max(IMAGE_DATA_URL_MAX_CHARS, "图片太大了，请重新拍一张")
  .regex(/^data:image\/(jpeg|png|webp);base64,/, "仅支持 JPG、PNG、WebP 格式的图片");

// 拍照或打字二选一
export const solveProblemRequestSchema = z
  .object({
    image: imageDataUrlSchema.optional(),
    text: z.string().trim().max(MESSAGE_MAX_CHARS, `题目不能超过 ${MESSAGE_MAX_CHARS} 字`).optional(),
  })
  .refine((v) => Boolean(v.image) !== Boolean(v.text), "请拍一道题，或者直接输入题目");
export type SolveProblemRequest = z.infer<typeof solveProblemRequestSchema>;

export const chatMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().max(MESSAGE_MAX_CHARS, `单条消息不能超过 ${MESSAGE_MAX_CHARS} 字`),
  image: imageDataUrlSchema.optional(),
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;

export const tutoringChatRequestSchema = z.object({
  token: z.string().min(1, "缺少题目凭证，请重新拍题"),
  messages: z
    .array(chatMessageSchema)
    .min(1, "消息不能为空")
    .max(CONVERSATION_MAX_MESSAGES, "这道题聊得太久了，请换一道题重新开始"),
});
export type TutoringChatRequest = z.infer<typeof tutoringChatRequestSchema>;
