import { isIP } from "node:net";
import { z } from "zod";
import { DEFAULT_NDJSON_FLUSH_MS } from "./infra/llm/ai-sdk";
import {
  isAllowedClientEntry,
  isLoopbackAddress,
} from "./modules/integration/allowed-clients";

const configSchema = z
  .object({
    PORT: z.coerce.number().int().positive().default(8787),
    // 默认只监听本机：浏览器经 Next 或 Nginx 转发访问后端，不直接暴露到外网
    HOST: z.string().default("127.0.0.1"),
    // 只配一个模型时必填；配置 LLM_MODELS 后由各模型的 apiKeyEnv 指定
    LLM_API_KEY: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().optional(),
    ),
    LLM_BASE_URL: z
      .url()
      .default("https://dashscope.aliyuncs.com/compatible-mode/v1"),
    LLM_MODEL: z.string().min(1).default("qwen3-vl-plus"),
    // 多个模型的 JSON 数组，见 docs/production-safeguards.md；不配置时只有 LLM_MODEL 一个
    LLM_MODELS: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().optional(),
    ),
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
    // reasoning 模式下合并细碎的流式片段，减少 NDJSON 体积；0 表示每个片段单独一行
    NDJSON_FLUSH_MS: z.coerce
      .number()
      .int()
      .min(0)
      .max(1000)
      .default(DEFAULT_NDJSON_FLUSH_MS),
    LLM_TRUST_PROXY: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    // 兼容现有 Ruoyu BFF：独立的本机监听端口，0 表示关闭。
    RUOYU_COMPAT_PORT: z.coerce.number().int().min(0).max(65535).default(0),
    // 兼容接口监听地址：默认 0.0.0.0，Docker 用 -p 直接发布即可被 BFF 访问；
    // 非回环地址必须用 RUOYU_COMPAT_ALLOWED_IPS 限定 BFF 的来源，设为 127.0.0.1 则只在本机可达
    RUOYU_COMPAT_HOST: z
      .string()
      .trim()
      .default("0.0.0.0")
      .refine((value) => isIP(value) !== 0, "必须是 IP 地址"),
    // 逗号分隔的 IP 或 CIDR，按 TCP 对端地址校验；本机回环始终放行
    RUOYU_COMPAT_ALLOWED_IPS: z
      .string()
      .default("")
      .transform((value) =>
        value
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      )
      .superRefine((entries, ctx) => {
        for (const entry of entries) {
          if (!isAllowedClientEntry(entry))
            ctx.addIssue({
              code: "custom",
              message: `${entry} 不是合法的 IP 或 CIDR`,
            });
        }
      }),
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
      config.RUOYU_COMPAT_PORT !== 0 &&
      config.RUOYU_COMPAT_PORT === config.PORT
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["RUOYU_COMPAT_PORT"],
        message: "兼容端口不能与 PORT 相同",
      });
    }
    if (
      config.RUOYU_COMPAT_PORT !== 0 &&
      !isLoopbackAddress(config.RUOYU_COMPAT_HOST) &&
      config.RUOYU_COMPAT_ALLOWED_IPS.length === 0
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["RUOYU_COMPAT_ALLOWED_IPS"],
        message:
          "兼容接口监听非回环地址时必须配置来源白名单；只在本机访问请设 RUOYU_COMPAT_HOST=127.0.0.1",
      });
    }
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

export interface ModelProfile {
  id: string;
  label: string;
  model: string;
  baseURL: string;
  // 只在内存里使用，不写库、不返回给管理页面
  apiKey: string;
  apiKeyEnv: string;
  dailyCalls?: number;
  requestOverrides?: Record<string, unknown>;
}

export type Config = z.infer<typeof configSchema> & {
  LLM_MODEL_PROFILES: ModelProfile[];
};

const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const profileSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "id 只能用小写字母、数字和连字符"),
    label: z.string().trim().min(1).max(60).optional(),
    model: z.string().trim().min(1).max(200),
    baseURL: z.url().optional(),
    apiKeyEnv: z
      .string()
      .regex(ENV_NAME, "apiKeyEnv 必须是环境变量名")
      .optional(),
    dailyCalls: z.number().int().positive().max(1000000).optional(),
    requestOverrides: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

// 不配置 LLM_MODELS 时沿用单模型变量，id 固定为 default
function modelProfiles(
  config: z.infer<typeof configSchema>,
  env: NodeJS.ProcessEnv,
): ModelProfile[] {
  if (!config.LLM_MODELS) {
    if (!config.LLM_API_KEY)
      throw new Error("配置错误：LLM_API_KEY: 缺少 LLM_API_KEY");
    return [
      {
        id: "default",
        label: config.LLM_MODEL,
        model: config.LLM_MODEL,
        baseURL: config.LLM_BASE_URL,
        apiKey: config.LLM_API_KEY,
        apiKeyEnv: "LLM_API_KEY",
      },
    ];
  }
  let raw: unknown;
  try {
    raw = JSON.parse(config.LLM_MODELS);
  } catch {
    throw new Error("配置错误：LLM_MODELS: 不是合法的 JSON");
  }
  const parsed = z
    .array(profileSchema)
    .min(1, "至少配置一个模型")
    .max(20)
    .safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`配置错误：LLM_MODELS: ${details}`);
  }
  const seen = new Set<string>();
  return parsed.data.map((profile) => {
    if (seen.has(profile.id))
      throw new Error(`配置错误：LLM_MODELS: id ${profile.id} 重复`);
    seen.add(profile.id);
    const apiKeyEnv = profile.apiKeyEnv ?? "LLM_API_KEY";
    const apiKey = env[apiKeyEnv];
    if (!apiKey)
      throw new Error(
        `配置错误：LLM_MODELS: 模型 ${profile.id} 的 ${apiKeyEnv} 未设置`,
      );
    return {
      id: profile.id,
      label: profile.label ?? profile.id,
      model: profile.model,
      baseURL: profile.baseURL ?? config.LLM_BASE_URL,
      apiKey,
      apiKeyEnv,
      ...(profile.dailyCalls ? { dailyCalls: profile.dailyCalls } : {}),
      ...(profile.requestOverrides
        ? { requestOverrides: profile.requestOverrides }
        : {}),
    };
  });
}

// 启动时校验，配置缺失直接退出，而不是等到第一次请求才报错
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`配置错误：${details}`);
  }
  return {
    ...result.data,
    LLM_MODEL_PROFILES: modelProfiles(result.data, env),
  };
}
