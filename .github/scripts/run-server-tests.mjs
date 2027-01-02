// Run one shard of apps/server tests. The shard file list is discovered from
// test/**/*.test.ts so new test files are picked up without editing a list.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { filesForShard, listServerTestFiles, shardNeedsS3 } from "./test-shards.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const serverDir = join(root, "apps", "server");

function parseArgs(argv) {
  let shard;
  let total;
  let report;
  let list = false;
  let needsS3 = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === "--shard") shard = Number(next());
    else if (arg === "--total") total = Number(next());
    else if (arg === "--report") report = next();
    else if (arg === "--list") list = true;
    else if (arg === "--needs-s3") needsS3 = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (shard === undefined) throw new Error("--shard is required");
  if (total === undefined) throw new Error("--total is required");
  if (!Number.isInteger(total) || total < 1) throw new Error(`--total must be a positive integer, got ${total}`);
  if (!Number.isInteger(shard) || shard < 1 || shard > total) {
    throw new Error(`--shard must be between 1 and ${total}, got ${shard}`);
  }
  return { shard, total, report, list, needsS3 };
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
const { shard, total, report, list, needsS3 } = args;

const allFiles = listServerTestFiles(serverDir);
const files = filesForShard(allFiles, shard, total);
if (files.length === 0) {
  console.error(`Shard ${shard}/${total} has no test files (${allFiles.length} discovered)`);
  process.exit(1);
}
if (needsS3) {
  console.log(shardNeedsS3(files) ? "true" : "false");
  process.exit(0);
}
if (list) {
  console.log(JSON.stringify({ shard, total, files }, null, 2));
  process.exit(0);
}

function findTsxCli() {
  for (const base of [join(root, "node_modules", "tsx"), join(serverDir, "node_modules", "tsx")]) {
    const pkgPath = join(base, "package.json");
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.tsx;
    if (!bin) continue;
    const cli = resolve(base, bin);
    if (existsSync(cli)) return cli;
  }
  return undefined;
}

const tsxCli = findTsxCli();
if (!tsxCli) {
  console.error("tsx CLI not found under node_modules; run npm ci first");
  process.exit(1);
}

// Node leaves one CPU idle by default; use every available core, bounded by
// the number of test files in this shard.
const testConcurrency = Math.min(files.length, Math.max(1, availableParallelism()));
console.log(
  `SHARD ${shard}/${total} (${files.length}/${allFiles.length} files, concurrency ${testConcurrency}): ${files.join(" ")}`,
);

let stdout = "";
const child = spawn(process.execPath, [tsxCli, `--test-concurrency=${testConcurrency}`, "--test", ...files], {
  cwd: serverDir,
  env: { ...process.env, NODE_ENV: "test" },
  stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  stdout += chunk;
  process.stdout.write(chunk);
});
child.stderr.on("data", (chunk) => {
  process.stderr.write(chunk);
});

function readTestSummary(output) {
  // Accept both the TAP reporter (# tests N) and the spec reporter (ℹ tests N).
  const plain = output.replace(/\u001b\[[0-9;]*m/g, "");
  const counts = {};
  for (const match of plain.matchAll(/^(?:#|ℹ)\s+([a-z_]+) (\d+)\s*$/gm)) {
    counts[match[1]] = Number(match[2]);
  }
  return {
    hasSummary: counts.tests !== undefined,
    tests: counts.tests ?? 0,
    pass: counts.pass ?? 0,
    fail: counts.fail ?? 0,
    skipped: counts.skipped ?? 0,
    cancelled: counts.cancelled ?? 0,
  };
}

child.on("error", (error) => {
  console.error(`Failed to start tsx: ${error.message}`);
  process.exitCode = 1;
});

child.on("close", (code, signal) => {
  const summary = readTestSummary(stdout);
  const result = {
    shard,
    total,
    files,
    discoveredFiles: allFiles.length,
    ...summary,
    exitCode: code,
    signal,
  };
  if (report) {
    const target = resolve(root, report);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(result, null, 2)}\n`);
  }
  console.log(`SHARD_RESULT ${JSON.stringify(result)}`);
  const failed =
    code !== 0 ||
    signal !== null ||
    !summary.hasSummary ||
    summary.tests <= 0 ||
    summary.fail > 0 ||
    summary.cancelled > 0 ||
    summary.skipped > 0;
  if (failed) {
    console.error(`Shard ${shard}/${total} failed (exit=${code}, signal=${signal})`);
    process.exitCode = code && code > 0 ? code : 1;
  }
});
