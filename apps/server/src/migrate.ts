// SQLite → PostgreSQL/S3 import for the stopped-service cutover (docs/migration.md).
// Usage: node server/migrate.js --source agent=/data/learning.sqlite
//          [--source learning=/data/old.sqlite] [--report report.json] [--dry-run]
// Reads DATABASE_URL and S3_* from the environment or ./.env, like the service.
import { existsSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { openDatabase } from "./infra/db/database";
import { s3ObjectStore } from "./infra/storage/object-store";
import { importSqlite, type ImportSource } from "./tools/sqlite-import";

// The same .env as the service, from the working directory.
if (existsSync(".env")) process.loadEnvFile(".env");

const env = z
  .object({
    DATABASE_URL: z.string().regex(/^postgres(?:ql)?:\/\//),
    S3_ENDPOINT: z.url(),
    S3_REGION: z.string().min(1).default("us-east-1"),
    S3_BUCKET: z.string().min(1),
    S3_ACCESS_KEY_ID: z.string().min(1),
    S3_SECRET_ACCESS_KEY: z.string().min(1),
    S3_PREFIX: z.string().default(""),
  })
  .safeParse(process.env);
const { values } = parseArgs({
  options: {
    source: { type: "string", multiple: true },
    report: { type: "string" },
    "dry-run": { type: "boolean", default: false },
  },
});
const sources: ImportSource[] = (values.source ?? []).map((value) => {
  const at = value.indexOf("=");
  if (at < 1) throw new Error(`--source 需要 <名称>=<路径>：${value}`);
  return { label: value.slice(0, at), path: value.slice(at + 1) };
});
if (!env.success || !sources.length) {
  console.error(
    "用法：DATABASE_URL=... S3_*=... node migrate.js --source <名称>=<SQLite路径> [--source ...] [--report 报告.json] [--dry-run]",
  );
  if (!env.success)
    console.error(
      env.error.issues.map((issue) => issue.path.join(".")).join(", "),
    );
  process.exit(1);
}
if (new Set(sources.map((source) => source.label)).size !== sources.length) {
  console.error("每个 --source 的名称必须不同，并在每次运行中保持一致");
  process.exit(1);
}

const config = env.data;
const store = s3ObjectStore({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  bucket: config.S3_BUCKET,
  accessKeyId: config.S3_ACCESS_KEY_ID,
  secretAccessKey: config.S3_SECRET_ACCESS_KEY,
  prefix: config.S3_PREFIX,
});
await store.check();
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
  if (values.report) writeFileSync(values.report, text + "\n", { mode: 0o600 });
  else console.log(text);
  console.log(
    report.ok
      ? `完成：没有差异${report.dryRun ? "（演练，未写入）" : ""}`
      : `完成，但有 ${report.discrepancies.length} 项差异需要处理，见报告`,
  );
  process.exitCode = report.ok ? 0 : 2;
} finally {
  await db.close();
}
