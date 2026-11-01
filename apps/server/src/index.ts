import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { openAgentDatabase } from "./infra/db/agent.database";
import { createCallLog } from "./infra/llm/call-log";
import { createModels } from "./infra/llm/models";

const envFile = [
  path.resolve(".env"),
  fileURLToPath(new URL("../../../.env", import.meta.url)),
].find((file) => existsSync(file));
if (envFile) process.loadEnvFile(envFile);

const config = loadConfig();
const db = openAgentDatabase(config.AGENT_DATABASE_PATH);
const log = createCallLog({ db });
const models = createModels({
  profiles: config.LLM_MODEL_PROFILES,
  db,
  log,
  dailyCalls: config.LLM_DAILY_CALL_LIMIT,
  maxOutputTokens: config.LLM_MAX_OUTPUT_TOKENS,
});
const app = createApp({
  model: models.model,
  modelCatalog: models.catalog,
  rateLimit: {
    requestsPerMinute: config.LLM_REQUESTS_PER_MINUTE,
    trustProxy: config.LLM_TRUST_PROXY,
  },
  ndjsonFlushMs: config.NDJSON_FLUSH_MS,
  llmAdmin: {
    log,
    dailyCallLimit: config.LLM_DAILY_CALL_LIMIT,
    models: models.admin,
  },
});
const ports = [config.PORT];
if (config.RUOYU_COMPAT_PORT) ports.push(config.RUOYU_COMPAT_PORT);
const servers = ports.map((port) =>
  serve({ fetch: app.fetch, port, hostname: config.HOST }, (info) => {
    console.log(
      `Agent API listening on http://${config.HOST}:${info.port} (private backend only)`,
    );
  }),
);

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    let remaining = servers.length;
    for (const server of servers) {
      server.close(() => {
        if (--remaining === 0) db.close();
      });
      if ("closeAllConnections" in server) server.closeAllConnections();
    }
  });
