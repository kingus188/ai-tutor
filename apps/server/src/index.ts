import { serve } from "@hono/node-server";
import { wrapLanguageModel } from "ai";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createChatModel } from "./infra/llm/ai-sdk";
import { callLogMiddleware, createCallLog } from "./infra/llm/call-log";
import { llmUsageLimit } from "./infra/llm/usage-limit";
import { createAuthService } from "./modules/auth/auth.service";
import { createLearningContext } from "./modules/learning/learning.context";

// 先找启动目录下的 .env（部署时是发布包根目录），再找仓库根目录的 .env（开发时，src/ 和 dist/ 都在根目录下三层）。
// 已经存在的环境变量不会被 .env 覆盖，所以也可以直接用 systemd 等注入
const ENV_FILES = [
  path.resolve(".env"),
  fileURLToPath(new URL("../../../.env", import.meta.url)),
];
const envFile = ENV_FILES.find((file) => existsSync(file));
if (envFile) process.loadEnvFile(envFile);

const config = loadConfig();
const auth = createAuthService({
  databasePath: config.AUTH_DATABASE_PATH,
  jwtSecret: config.AUTH_JWT_SECRET,
  adminUsername: config.AUTH_ADMIN_USERNAME,
  adminPassword: config.AUTH_ADMIN_PASSWORD,
});
const learning = createLearningContext({
  databasePath: config.LEARNING_DATABASE_PATH,
  auth,
});

const callLog = createCallLog({ db: learning.db });

const app = createApp({
  auth,
  learning,
  lexarborBaseUrl: config.LEXARBOR_BASE_URL,
  cookieSecure: config.AUTH_COOKIE_SECURE,
  rateLimit: {
    requestsPerMinute: config.LLM_REQUESTS_PER_MINUTE,
    trustProxy: config.LLM_TRUST_PROXY,
  },
  llmAdmin: { log: callLog, dailyCallLimit: config.LLM_DAILY_CALL_LIMIT },
  // 每日额度在最外层预占；调用记录贴着服务商模型，记下每次实际发出的调用
  model: wrapLanguageModel({
    model: wrapLanguageModel({
      model: createChatModel({
        apiKey: config.LLM_API_KEY,
        baseURL: config.LLM_BASE_URL,
        model: config.LLM_MODEL,
      }),
      middleware: callLogMiddleware({ log: callLog, modelId: "default" }),
    }),
    middleware: llmUsageLimit({
      db: learning.db,
      dailyCalls: config.LLM_DAILY_CALL_LIMIT,
      maxOutputTokens: config.LLM_MAX_OUTPUT_TOKENS,
    }),
  }),
});

const server = serve(
  { fetch: app.fetch, port: config.PORT, hostname: config.HOST },
  (info) => {
    console.log(`server listening on http://${config.HOST}:${info.port}`);
  },
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close(() => {
      learning.db.close();
      auth.close();
      process.exit(0);
    });
    if ("closeAllConnections" in server) server.closeAllConnections();
  });
}
