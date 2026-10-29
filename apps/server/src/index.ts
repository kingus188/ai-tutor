import { serve } from "@hono/node-server";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createCallLog } from "./infra/llm/call-log";
import { createModels } from "./infra/llm/models";
import { createAuthService } from "./modules/auth/auth.service";
import { createLearningContext } from "./modules/learning/learning.context";
import { createAllowedClients } from "./modules/integration/allowed-clients";
import { createRuoyuApp } from "./modules/integration/ruoyu.app";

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
const models = createModels({
  profiles: config.LLM_MODEL_PROFILES,
  db: learning.db,
  log: callLog,
  dailyCalls: config.LLM_DAILY_CALL_LIMIT,
  maxOutputTokens: config.LLM_MAX_OUTPUT_TOKENS,
});

const app = createApp({
  auth,
  learning,
  lexarborBaseUrl: config.LEXARBOR_BASE_URL,
  cookieSecure: config.AUTH_COOKIE_SECURE,
  rateLimit: {
    requestsPerMinute: config.LLM_REQUESTS_PER_MINUTE,
    trustProxy: config.LLM_TRUST_PROXY,
  },
  ndjsonFlushMs: config.NDJSON_FLUSH_MS,
  llmAdmin: {
    log: callLog,
    dailyCallLimit: config.LLM_DAILY_CALL_LIMIT,
    models: models.admin,
  },
  model: models.model,
  modelCatalog: models.catalog,
});

const server = serve(
  { fetch: app.fetch, port: config.PORT, hostname: config.HOST },
  (info) => {
    console.log(`server listening on http://${config.HOST}:${info.port}`);
  },
);

const compatServer = config.RUOYU_COMPAT_PORT
  ? serve(
      {
        fetch: createRuoyuApp({
          model: models.model,
          modelCatalog: models.catalog,
          ndjsonFlushMs: config.NDJSON_FLUSH_MS,
          rateLimit: {
            requestsPerMinute: config.LLM_REQUESTS_PER_MINUTE,
            trustProxy: config.LLM_TRUST_PROXY,
          },
          ...(config.RUOYU_COMPAT_ALLOWED_IPS.length > 0
            ? {
                allowedClients: createAllowedClients(
                  config.RUOYU_COMPAT_ALLOWED_IPS,
                ),
              }
            : {}),
        }).fetch,
        hostname: config.RUOYU_COMPAT_HOST,
        port: config.RUOYU_COMPAT_PORT,
      },
      (info) => {
        const host = config.RUOYU_COMPAT_HOST.includes(":")
          ? `[${config.RUOYU_COMPAT_HOST}]`
          : config.RUOYU_COMPAT_HOST;
        const allowed = config.RUOYU_COMPAT_ALLOWED_IPS.length
          ? `allowed clients: loopback, ${config.RUOYU_COMPAT_ALLOWED_IPS.join(", ")}`
          : "loopback clients only";
        console.log(
          `Ruoyu compatibility listening on http://${host}:${info.port} (${allowed})`,
        );
      },
    )
  : undefined;

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    const servers = compatServer ? [server, compatServer] : [server];
    let pending = servers.length;
    for (const listener of servers) {
      listener.close(() => {
        if (--pending !== 0) return;
        learning.db.close();
        auth.close();
        process.exit(0);
      });
      if ("closeAllConnections" in listener) listener.closeAllConnections();
    }
  });
}
