import { serve } from "@hono/node-server";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createSealer } from "./infra/crypto/sealer";
import { createChatModel } from "./infra/llm/ai-sdk";

// 读取项目根目录的 .env（src/ 和 dist/ 都在根目录下三层）。
// 生产环境可以直接注入环境变量，已有的变量不会被 .env 覆盖
const ENV_FILE = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const config = loadConfig();

const app = createApp({
  model: createChatModel({
    apiKey: config.LLM_API_KEY,
    baseURL: config.LLM_BASE_URL,
    model: config.LLM_MODEL,
  }),
  sealer: createSealer(config.SOLUTION_SECRET),
});

serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  console.log(`server listening on http://localhost:${info.port}`);
});
