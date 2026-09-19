import { z } from "zod";

const configSchema = z.object({
  PORT: z.coerce.number().int().positive().default(8787),
  // 默认只监听本机：浏览器经 Next 或 Nginx 转发访问后端，不直接暴露到外网
  HOST: z.string().default("127.0.0.1"),
  LLM_API_KEY: z.string().min(1, "缺少 LLM_API_KEY"),
  LLM_BASE_URL: z.url().default("https://dashscope.aliyuncs.com/compatible-mode/v1"),
  LLM_MODEL: z.string().min(1).default("qwen3-vl-plus"),
  SOLUTION_SECRET: z.string().min(16, "SOLUTION_SECRET 至少 16 位"),
});

export type Config = z.infer<typeof configSchema>;

// 启动时校验，配置缺失直接退出，而不是等到第一次请求才报错
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`配置错误：${details}`);
  }
  return result.data;
}
