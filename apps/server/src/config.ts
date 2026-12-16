import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { reasoningEfforts, type ReasoningEffort } from "@ai-tutor/shared";
import { isIP } from "node:net";
import {
  DEFAULT_TUTORING_MAX_CONCURRENT,
  DEFAULT_WORKSHEET_MAX_CONCURRENT,
} from "./concurrency";
import {
  isAllowedClientEntry,
  isLoopbackAddress,
} from "./modules/integration/allowed-clients";
import { DEFAULT_STREAM_EVENT_FLUSH_MS } from "./infra/llm/ai-sdk";
import { learningBaseUrl } from "./modules/tutoring/learning-tools";

// PostgreSQL and object storage, shared by the service and the offline tools
// (migrate.js, backfill-titles.js) so they address the same database and keys.
const storageShape = {
  // All online data lives in PostgreSQL; there is no SQLite fallback.
  DATABASE_URL: z
    .string({ error: "必须配置 PostgreSQL 连接串（postgres://...）" })
    .regex(/^postgres(?:ql)?:\/\//, "必须是 postgres:// 连接串"),
  // Image bytes live in private S3-compatible object storage (path-style requests).
  S3_ENDPOINT: z
    .url({ error: "必须配置对象存储地址（https://...）" })
    .regex(/^https?:\/\//, "必须是 http(s) 地址"),
  S3_REGION: z.string().min(1).default("us-east-1"),
  S3_BUCKET: z
    .string({ error: "必须配置对象存储桶名" })
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, "桶名无效"),
  S3_ACCESS_KEY_ID: z.string({ error: "必须配置对象存储访问密钥" }).min(1),
  S3_SECRET_ACCESS_KEY: z.string({ error: "必须配置对象存储访问密钥" }).min(1),
  S3_PREFIX: z
    .string()
    .regex(
      /^(?:(?!\.+\/)[A-Za-z0-9._-]+\/)*$/,
      "前缀须以 / 结尾，只含字母数字和 ._-，且不能有 . 或 .. 段",
    )
    .default(""),
};
const storageSchema = z.object(storageShape);
export type StorageConfig = z.infer<typeof storageSchema>;

/** zod issues as one `path: message` list, for the `配置错误：` prefix. */
const errorDetails = (error: z.ZodError) =>
  error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");

export function loadStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
): StorageConfig {
  const result = storageSchema.safeParse(env);
  if (!result.success)
    throw new Error(`配置错误：${errorDetails(result.error)}`);
  return result.data;
}

/** The service's .env: the working directory's, else the repository root's (development). */
export function loadEnvFile() {
  const file = [
    path.resolve(".env"),
    fileURLToPath(new URL("../../../.env", import.meta.url)),
  ].find((candidate) => existsSync(candidate));
  if (file) process.loadEnvFile(file);
}

const configSchema = z
  .object({
    PORT: z.coerce.number().int().positive().max(65535).default(8787),
    // No account login: all listeners must stay behind a trusted backend.
    HOST: z.enum(["127.0.0.1", "::1", "localhost"]).default("127.0.0.1"),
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
    LLM_MAX_OUTPUT_TOKENS: z.coerce
      .number()
      .int()
      .positive()
      .max(100000)
      .default(4096),
    // NDJSON 和 SSE 都会合并同类型的短片段。设为 0 时逐个发送。
    NDJSON_FLUSH_MS: z.coerce
      .number()
      .int()
      .min(0)
      .max(1000)
      .default(DEFAULT_STREAM_EVENT_FLUSH_MS),
    LLM_TRUST_PROXY: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    // 兼容现有 Ruoyu BFF：独立的本机监听端口，0 表示关闭。
    RUOYU_COMPAT_PORT: z.coerce.number().int().min(0).max(65535).default(0),
    RUOYU_COMPAT_HOST: z
      .string()
      .trim()
      .default("0.0.0.0")
      .refine((value) => isIP(value) !== 0, "必须是 IP 地址"),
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
        for (const entry of entries)
          if (!isAllowedClientEntry(entry))
            ctx.addIssue({
              code: "custom",
              message: `${entry} 不是合法的 IP 或 CIDR`,
            });
      }),
    RUOYU_LEARNING_URL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .string()
        .transform((value, ctx) => {
          try {
            return learningBaseUrl(value);
          } catch {
            ctx.addIssue({
              code: "custom",
              message: "Invalid RUOYU_LEARNING_URL",
            });
            return z.NEVER;
          }
        })
        .optional(),
    ),
    RUOYU_QUESTIONS_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    QUESTION_ORGANIZER_MODEL: z.string().min(1).optional(),
    EMENDA_ANALYSIS_KEY: z.string().min(32).max(256).optional(),
    QUESTION_INTAKE_MODEL: z.string().min(1).optional(),
    WORKSHEET_TIMEOUT_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(1800)
      .default(600),
    WORKSHEET_MAX_CONCURRENT: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_WORKSHEET_MAX_CONCURRENT),
    // Model-backed tutoring turns across both listeners; each owner holds at most one.
    TUTORING_MAX_CONCURRENT: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_TUTORING_MAX_CONCURRENT),
    CAPACITY_LOG_SECONDS: z.coerce.number().int().min(0).max(86400).default(0),
    ...storageShape,
  })
  .superRefine((config, ctx) => {
    if (config.RUOYU_QUESTIONS_ENABLED && !config.RUOYU_LEARNING_URL)
      ctx.addIssue({
        code: "custom",
        path: ["RUOYU_LEARNING_URL"],
        message: "Question preparation requires the trusted learning callback",
      });
    if (config.RUOYU_QUESTIONS_ENABLED && !config.QUESTION_ORGANIZER_MODEL)
      ctx.addIssue({
        code: "custom",
        path: ["QUESTION_ORGANIZER_MODEL"],
        message: "Select an existing ordinary model for question organization",
      });
    if (
      config.RUOYU_COMPAT_PORT !== 0 &&
      !isLoopbackAddress(config.RUOYU_COMPAT_HOST) &&
      config.RUOYU_COMPAT_ALLOWED_IPS.length === 0
    )
      ctx.addIssue({
        code: "custom",
        path: ["RUOYU_COMPAT_ALLOWED_IPS"],
        message:
          "兼容接口监听非回环地址时必须配置来源白名单；本机调用请设 RUOYU_COMPAT_HOST=127.0.0.1",
      });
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
  });

export interface ModelProfile {
  id: string;
  label: string;
  model: string;
  baseURL: string;
  // 只在内存里使用，不写库、不返回给管理页面
  apiKey: string;
  apiKeyEnv: string;
  requestOverrides?: Record<string, unknown>;
  supportedReasoningEfforts?: ReasoningEffort[];
  openAgent?: {
    username: string;
    agentId: string;
    certificateSha256?: string;
  };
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
    requestOverrides: z.record(z.string(), z.unknown()).optional(),
    supportedReasoningEfforts: z.array(z.enum(reasoningEfforts)).optional(),
    openAgent: z
      .object({
        username: z.string().trim().min(1).max(128),
        agentId: z.string().trim().min(1).max(128).default("default"),
        certificateSha256: z
          .string()
          .regex(/^[a-fA-F0-9]{64}$/, "必须是 SHA-256 证书指纹")
          .transform((value) => value.toLowerCase())
          .optional(),
      })
      .strict()
      .optional(),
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
  if (
    Array.isArray(raw) &&
    raw.some((item) => typeof item === "object" && item && "dailyCalls" in item)
  )
    throw new Error(
      "配置错误：LLM_MODELS: dailyCalls 已移除，不再有应用内的每日调用额度。请删除该字段，花费在模型服务商处设置额度",
    );
  const parsed = z
    .array(profileSchema)
    .min(1, "至少配置一个模型")
    .max(20)
    .safeParse(raw);
  if (!parsed.success) {
    const details = errorDetails(parsed.error);
    throw new Error(`配置错误：LLM_MODELS: ${details}`);
  }
  const seen = new Set<string>();
  return parsed.data.map((profile) => {
    if (seen.has(profile.id))
      throw new Error(`配置错误：LLM_MODELS: id ${profile.id} 重复`);
    seen.add(profile.id);
    if (profile.openAgent) {
      if (!profile.baseURL)
        throw new Error("配置错误：OpenAgent 必须显式配置 baseURL");
      const url = new URL(profile.baseURL);
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      if (
        (url.protocol !== "https:" && !(url.protocol === "http:" && local)) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== "/"
      )
        throw new Error(
          "配置错误：OpenAgent baseURL 必须是 HTTPS 根地址，本机测试可用 HTTP",
        );
      if (profile.openAgent.certificateSha256 && url.protocol !== "https:")
        throw new Error("配置错误：OpenAgent 证书指纹仅适用于 HTTPS");
      if (profile.requestOverrides)
        throw new Error("配置错误：OpenAgent 不支持 requestOverrides");
    }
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
      ...(profile.supportedReasoningEfforts && {
        supportedReasoningEfforts: profile.supportedReasoningEfforts,
      }),
      ...(profile.requestOverrides
        ? { requestOverrides: profile.requestOverrides }
        : {}),
      ...(profile.openAgent ? { openAgent: profile.openAgent } : {}),
    };
  });
}

// 启动时校验，配置缺失直接退出，而不是等到第一次请求才报错
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Also with DATABASE_URL set: starting on an empty database next to a forgotten
  // SQLite setting would silently drop history. Remove the settings once migrated.
  if (env.AGENT_DATABASE_PATH || env.LEARNING_DATABASE_PATH)
    throw new Error(
      `配置错误：${env.DATABASE_URL ? "AGENT_DATABASE_PATH/LEARNING_DATABASE_PATH" : "DATABASE_URL"}: 已不再使用 SQLite（AGENT_DATABASE_PATH/LEARNING_DATABASE_PATH）。请配置 PostgreSQL，按 docs/deploy.md 迁移历史数据后删除这两项设置`,
    );
  // A deployment that still sets it would believe it has a spending cap.
  if (env.LLM_DAILY_CALL_LIMIT !== undefined)
    throw new Error(
      "配置错误：LLM_DAILY_CALL_LIMIT: 已移除，不再有应用内的每日调用额度。请删除该设置，花费在模型服务商处设置额度",
    );
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const details = errorDetails(result.error);
    throw new Error(`配置错误：${details}`);
  }
  return {
    ...result.data,
    LLM_MODEL_PROFILES: validatedProfiles(result.data, env),
  };
}

function validatedProfiles(
  config: z.infer<typeof configSchema>,
  env: NodeJS.ProcessEnv,
) {
  const profiles = modelProfiles(config, env);
  for (const id of [
    config.QUESTION_ORGANIZER_MODEL,
    config.QUESTION_INTAKE_MODEL,
  ])
    if (id && !profiles.some((profile) => profile.id === id))
      throw new Error("配置错误：题目处理模型不在现有模型配置中");
  return profiles;
}
