import { s3ObjectStore } from "./infra/storage/object-store";
import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { worksheetAdmission } from "./modules/problem/image-analysis.routes";
import { loadConfig, loadEnvFile } from "./config";
import { startCapacityLog } from "./infra/capacity-log";
import { openDatabase } from "./infra/db/database";
import { createCallLog } from "./infra/llm/call-log";
import { createModels } from "./infra/llm/models";
import { ConversationRepository } from "./modules/tutoring/conversation.repository";
import { createAllowedClients } from "./modules/integration/allowed-clients";
import { QuestionOrganizer } from "./modules/tutoring/question-organizer";
import { TutoringAdmission } from "./modules/tutoring/admission";
import { MemoryService } from "./modules/tutoring/memory.service";

loadEnvFile();

const config = loadConfig();
// Connects, then applies pending schema migrations under an advisory lock.
const db = await openDatabase(config.DATABASE_URL);
const log = createCallLog({ db });
const models = await createModels({
  profiles: config.LLM_MODEL_PROFILES,
  db,
  log,
  maxOutputTokens: config.LLM_MAX_OUTPUT_TOKENS,
  worksheetModelId: config.QUESTION_INTAKE_MODEL,
  worksheetTimeoutMs: config.WORKSHEET_TIMEOUT_SECONDS * 1000,
});
const images = s3ObjectStore({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  bucket: config.S3_BUCKET,
  accessKeyId: config.S3_ACCESS_KEY_ID,
  secretAccessKey: config.S3_SECRET_ACCESS_KEY,
  prefix: config.S3_PREFIX,
});
// Refuse to start without a reachable, writable-credential bucket.
await images.check().catch((error) => {
  throw new Error(`对象存储不可用：${(error as Error).message}`);
});
const conversations = new ConversationRepository(db, images);
// Mark executions left running by a previous process as interrupted.
await conversations.init();
const dependencies = {
  conversations,
  tutoringAdmission: new TutoringAdmission(config.TUTORING_MAX_CONCURRENT),
  memory: new MemoryService(models.model, conversations.memories),
  model: models.model,
  titleModel: models.model,
  modelCatalog: models.catalog,
  reasoningEfforts: models.reasoningEfforts,
  rateLimit: {
    requestsPerMinute: config.LLM_REQUESTS_PER_MINUTE,
    trustProxy: config.LLM_TRUST_PROXY,
  },
  streamEventFlushMs: config.NDJSON_FLUSH_MS,
  learningUrl: config.RUOYU_LEARNING_URL,
  questionsEnabled: config.RUOYU_QUESTIONS_ENABLED,
  imageAnalysis: {
    key: config.EMENDA_ANALYSIS_KEY,
    candidates: models.worksheetCandidates,
    timeoutMs: config.WORKSHEET_TIMEOUT_SECONDS * 1000,
    admission: worksheetAdmission(config.WORKSHEET_MAX_CONCURRENT),
  },
};
const app = createApp({
  ...dependencies,
  llmAdmin: {
    log,
    models: models.admin,
  },
});
const organizer = config.RUOYU_QUESTIONS_ENABLED
  ? new QuestionOrganizer(
      dependencies.conversations,
      models.model,
      config.QUESTION_ORGANIZER_MODEL!,
    )
  : undefined;
organizer?.start();
const listeners: { app: typeof app; port: number; hostname: string }[] = [
  { app, port: config.PORT, hostname: config.HOST },
];
if (config.RUOYU_COMPAT_PORT)
  listeners.push({
    // Remote BFFs get Agent routes, never model-management endpoints.
    app: createApp({
      ...dependencies,
      allowedClients: createAllowedClients(config.RUOYU_COMPAT_ALLOWED_IPS),
    }),
    port: config.RUOYU_COMPAT_PORT,
    hostname: config.RUOYU_COMPAT_HOST,
  });
const servers = listeners.map(({ app, port, hostname }) =>
  serve({ fetch: app.fetch, port, hostname }, (info) => {
    console.log(
      `Agent API listening on ${hostname}:${info.port} (private backend only)`,
    );
  }),
);
console.log(
  `Admission limits: WORKSHEET_MAX_CONCURRENT=${config.WORKSHEET_MAX_CONCURRENT}, TUTORING_MAX_CONCURRENT=${config.TUTORING_MAX_CONCURRENT}`,
);

const stopCapacityLog = startCapacityLog(config.CAPACITY_LOG_SECONDS, () => ({
  tutoringActive: dependencies.tutoringAdmission.active,
  ...dependencies.imageAnalysis.admission.snapshot(),
  providerActive: models.activeProviderCalls,
}));

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    stopCapacityLog?.();
    const executionsStopped = dependencies.conversations.executions.shutdown();
    let remaining = servers.length;
    for (const server of servers) {
      server.close(() => {
        if (--remaining === 0)
          void Promise.allSettled([organizer?.stop(), executionsStopped])
            .then(() => log.flush())
            .then(() => db.close());
      });
      if ("closeAllConnections" in server) server.closeAllConnections();
    }
  });
