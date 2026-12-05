// SQLite → PostgreSQL/S3 import for the stopped-service cutover (docs/migration.md).
// Usage: node server/migrate.js --source agent=/data/learning.sqlite
//          [--source learning=/data/old.sqlite] [--report report.json] [--dry-run]
// Reads DATABASE_URL and S3_* from the environment or .env, exactly as the service does.
import { chmodSync, closeSync, openSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadEnvFile, loadStorageConfig, type StorageConfig } from "./config";
import { openDatabase } from "./infra/db/database";
import { s3ObjectStore } from "./infra/storage/object-store";
import { importSqlite, type ImportSource } from "./tools/sqlite-import";

loadEnvFile();
let config: StorageConfig;
try {
  config = loadStorageConfig();
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
const { values } = parseArgs({
  options: {
    source: { type: "string", multiple: true },
    report: { type: "string" },
    "dry-run": { type: "boolean", default: false },
  },
});
const sources: ImportSource[] = (values.source ?? []).map((value) => {
  const at = value.indexOf("=");
  if (at < 1) {
    console.error(`--source 需要 <名称>=<路径>：${value}`);
    process.exit(1);
  }
  return { label: value.slice(0, at), path: value.slice(at + 1) };
});
if (!sources.length) {
  console.error(
    "用法：node migrate.js --source <名称>=<SQLite路径> [--source ...] [--report 报告.json] [--dry-run]",
  );
  process.exit(1);
}
if (new Set(sources.map((source) => source.label)).size !== sources.length) {
  console.error("每个 --source 的名称必须不同，并在每次运行中保持一致");
  process.exit(1);
}

const store = s3ObjectStore({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  bucket: config.S3_BUCKET,
  accessKeyId: config.S3_ACCESS_KEY_ID,
  secretAccessKey: config.S3_SECRET_ACCESS_KEY,
  prefix: config.S3_PREFIX,
});
await store.check();
// Fail before importing, not after, if the report cannot be written.
if (values.report) {
  try {
    // Appending nothing: an earlier report stays until this run's replaces it.
    closeSync(openSync(values.report, "a", 0o600));
    chmodSync(values.report, 0o600);
  } catch (error) {
    console.error(`无法写入报告 ${values.report}：${(error as Error).message}`);
    process.exit(1);
  }
}
const db = await openDatabase(config.DATABASE_URL);
try {
  const report = await importSqlite({
    db,
    store,
    sources,
    dryRun: values["dry-run"],
    log: (line) => console.log(line),
  });
  const text = JSON.stringify(report, null, 2);
  let written = false;
  if (values.report)
    try {
      writeFileSync(values.report, text + "\n", { mode: 0o600 });
      chmodSync(values.report, 0o600);
      written = true;
    } catch (error) {
      console.error(
        `报告写入失败（${(error as Error).message}），改为输出到标准输出：`,
      );
    }
  if (!written) console.log(text);
  console.log(
    report.ok
      ? `完成：没有差异${report.dryRun ? "（演练，未写入）" : ""}`
      : `完成，但有 ${report.discrepancies.length} 项差异需要处理，见报告`,
  );
  process.exitCode = report.ok ? 0 : 2;
} finally {
  await db.close();
}
