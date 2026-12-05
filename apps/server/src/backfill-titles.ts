// AI titles for conversations imported from SQLite (docs/migration.md). Run after the
// import with the service's .env; re-run until the report is complete.
// Usage: node server/backfill-titles.js [--max-calls 200] [--report titles.json]
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, loadEnvFile } from "./config";
import { openDatabase } from "./infra/db/database";
import { createCallLog } from "./infra/llm/call-log";
import { createModels } from "./infra/llm/models";
import { s3ObjectStore } from "./infra/storage/object-store";
import { BackfillRunning, backfillTitles } from "./tools/title-backfill";

loadEnvFile();

const { values } = parseArgs({
  options: {
    "max-calls": { type: "string", default: "200" },
    report: { type: "string" },
  },
});
const maxCalls = Number(values["max-calls"]);
if (!Number.isInteger(maxCalls) || maxCalls < 1) {
  console.error("--max-calls 必须是正整数");
  process.exit(1);
}
const config = loadConfig();
// Fail before spending model calls, not after, if the report cannot be written.
if (values.report) {
  try {
    // Without creating it: an aborted run leaves no empty report behind, and an
    // earlier report stays until this run's replaces it.
    if (existsSync(values.report)) {
      if (!statSync(values.report).isFile()) throw new Error("不是普通文件");
      // Narrowed to 0600 when written; an aborted run leaves it as it was.
      accessSync(values.report, constants.W_OK);
    } else accessSync(dirname(resolve(values.report)), constants.W_OK);
  } catch (error) {
    console.error(`无法写入报告 ${values.report}：${(error as Error).message}`);
    process.exit(1);
  }
}
const db = await openDatabase(config.DATABASE_URL);
try {
  const store = s3ObjectStore({
    endpoint: config.S3_ENDPOINT,
    region: config.S3_REGION,
    bucket: config.S3_BUCKET,
    accessKeyId: config.S3_ACCESS_KEY_ID,
    secretAccessKey: config.S3_SECRET_ACCESS_KEY,
    prefix: config.S3_PREFIX,
  });
  await store.check();
  const log = createCallLog({ db });
  // The same routes, quotas and call log as the service: backfill calls count
  // against LLM_DAILY_CALL_LIMIT, so keep --max-calls well below it.
  const models = await createModels({
    profiles: config.LLM_MODEL_PROFILES,
    db,
    log,
    dailyCalls: config.LLM_DAILY_CALL_LIMIT,
    maxOutputTokens: config.LLM_MAX_OUTPUT_TOKENS,
    worksheetModelId: config.QUESTION_INTAKE_MODEL,
  });
  // One model, no fallback: each attempt is exactly one provider call, so
  // --max-calls bounds what the run takes from the daily quota.
  // Enabled ones only (candidates() falls back to every model when none is).
  const settings = models.admin.settings.get();
  const modelId = settings.order.find((id) => !settings.disabled.includes(id));
  const model = modelId && models.admin.routed.get(modelId);
  if (!model) throw new Error("没有已启用的模型");
  let report;
  try {
    report = await backfillTitles({
      db,
      store,
      model,
      modelId,
      maxCalls,
      log: (line) => console.log(line),
    });
  } finally {
    // Calls already made are logged even if the run stops on an error.
    await log.flush();
  }
  const text = JSON.stringify(report, null, 2);
  let written = false;
  if (values.report)
    try {
      writeFileSync(values.report, text + "\n", { mode: 0o600 });
      // Also when the file already existed with wider permissions.
      chmodSync(values.report, 0o600);
      written = true;
    } catch (error) {
      console.error(
        `报告写入失败（${(error as Error).message}），改为输出到标准输出：`,
      );
    }
  if (!written) console.log(text);
  const { generated, fallback, failed, pending } = report.counts;
  console.log(
    `生成 ${generated}，证据不足保留原标题 ${fallback}，失败待重试 ${failed}，未处理 ${pending}${report.complete ? "：全部完成" : "：请稍后重跑"}`,
  );
  process.exitCode = report.complete ? 0 : 2;
} catch (error) {
  if (!(error instanceof BackfillRunning)) throw error;
  console.error(
    "另一个标题回填正在运行（或刚异常退出，租约 10 分钟后过期），请稍后再试",
  );
  process.exitCode = 1;
} finally {
  await db.close();
}
