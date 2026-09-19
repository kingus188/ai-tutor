import { serve } from "@hono/node-server";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createSealer } from "./infra/crypto/sealer";
import { createChatModel } from "./infra/llm/ai-sdk";

// 先找启动目录下的 .env（部署时是发布包根目录），再找仓库根目录的 .env（开发时，src/ 和 dist/ 都在根目录下三层）。
// 已经存在的环境变量不会被 .env 覆盖，所以也可以直接用 systemd 等注入
const ENV_FILES = [path.resolve(".env"), fileURLToPath(new URL("../../../.env", import.meta.url))];
const envFile = ENV_FILES.find((file) => existsSync(file));
if (envFile) process.loadEnvFile(envFile);

const config = loadConfig();

const app = createApp({
  model: createChatModel({
    apiKey: config.LLM_API_KEY,
    baseURL: config.LLM_BASE_URL,
    model: config.LLM_MODEL,
  }),
  sealer: createSealer(config.SOLUTION_SECRET),
});

serve({ fetch: app.fetch, port: config.PORT, hostname: config.HOST }, (info) => {
  console.log(`server listening on http://${config.HOST}:${info.port}`);
});
