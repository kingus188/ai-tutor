import { z } from "zod";

const configSchema = z
  .object({
    PORT: z.coerce.number().int().positive().default(8787),
    // 默认只监听本机：浏览器经 Next 或 Nginx 转发访问后端，不直接暴露到外网
    HOST: z.string().default("127.0.0.1"),
    LLM_API_KEY: z.string().min(1, "缺少 LLM_API_KEY"),
    LLM_BASE_URL: z
      .url()
      .default("https://dashscope.aliyuncs.com/compatible-mode/v1"),
    LLM_MODEL: z.string().min(1).default("qwen3-vl-plus"),
    LLM_REQUESTS_PER_MINUTE: z.coerce
      .number()
      .int()
      .positive()
      .max(10000)
      .default(30),
    LLM_DAILY_CALL_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .max(1000000)
      .default(1000),
    LLM_MAX_OUTPUT_TOKENS: z.coerce
      .number()
      .int()
      .positive()
      .max(100000)
      .default(4096),
    LLM_TRUST_PROXY: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    AUTH_JWT_SECRET: z.string().min(32, "AUTH_JWT_SECRET 至少需要 32 个字符"),
    AUTH_DATABASE_PATH: z.string().min(1).default("data/auth.sqlite"),
    LEARNING_DATABASE_PATH: z.string().min(1).default("data/learning.sqlite"),
    LEXARBOR_BASE_URL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.url().optional(),
    ),
    AUTH_ADMIN_USERNAME: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().trim().min(1).optional(),
    ),
    AUTH_ADMIN_PASSWORD: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(1).optional(),
    ),
    AUTH_COOKIE_SECURE: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
  })
  .superRefine((config, ctx) => {
    if (
      Boolean(config.AUTH_ADMIN_USERNAME) !==
      Boolean(config.AUTH_ADMIN_PASSWORD)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["AUTH_ADMIN_USERNAME"],
        message: "AUTH_ADMIN_USERNAME 和 AUTH_ADMIN_PASSWORD 必须同时配置",
      });
    }
  });

export type Config = z.infer<typeof configSchema>;

// 启动时校验，配置缺失直接退出，而不是等到第一次请求才报错
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`配置错误：${details}`);
  }
  return result.data;
}
