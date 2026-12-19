// Verify shard reports cover every server test file exactly once and agree with
// the shard partition, then print aggregate test counts.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { filesForShard, listServerTestFiles } from "./test-shards.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const serverDir = join(root, "apps", "server");

function parseArgs(argv) {
  let reports;
  let total;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === "--reports") reports = next();
    else if (arg === "--total") total = Number(next());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!reports) throw new Error("--reports is required");
  if (!Number.isInteger(total) || total < 1) throw new Error(`--total must be a positive integer, got ${total}`);
  return { reports, total };
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(2);
}

const allFiles = listServerTestFiles(serverDir);
const reportsDir = resolve(root, args.reports);
const problems = [];
const covered = new Map();
const results = [];

for (let shard = 1; shard <= args.total; shard += 1) {
  const reportPath = join(reportsDir, `test-shard-${shard}.json`);
  if (!existsSync(reportPath)) {
    problems.push(`missing report for shard ${shard}: ${reportPath}`);
    continue;
  }
  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch (error) {
    problems.push(`shard ${shard}: unreadable report: ${error.message}`);
    continue;
  }
  if (report.shard !== shard || report.total !== args.total) {
    problems.push(`shard ${shard}: report is for ${report.shard}/${report.total}`);
  }
  if (report.exitCode !== 0 || report.signal !== null) {
    problems.push(`shard ${shard}: exitCode=${report.exitCode} signal=${report.signal}`);
  }
  if (report.hasSummary !== true) problems.push(`shard ${shard}: test runner summary missing`);
  if (!(report.tests > 0)) problems.push(`shard ${shard}: no tests executed`);
  if (report.fail !== 0 || report.cancelled !== 0) {
    problems.push(`shard ${shard}: fail=${report.fail} cancelled=${report.cancelled}`);
  }
  if (report.skipped !== 0) problems.push(`shard ${shard}: skipped=${report.skipped} (no test may be skipped)`);
  if (report.tests !== report.pass) problems.push(`shard ${shard}: tests=${report.tests} but pass=${report.pass}`);
  const expected = filesForShard(allFiles, shard, args.total);
  const actual = Array.isArray(report.files) ? report.files : [];
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    problems.push(
      `shard ${shard}: files do not match the expected partition (expected ${expected.length}, got ${actual.length})`,
    );
  }
  for (const file of actual) {
    if (covered.has(file)) problems.push(`duplicate coverage of ${file} in shards ${covered.get(file)} and ${shard}`);
    covered.set(file, shard);
  }
  results.push(report);
}

for (const file of allFiles) {
  if (!covered.has(file)) problems.push(`test file not covered by any shard: ${file}`);
}
for (const file of covered.keys()) {
  if (!allFiles.includes(file)) problems.push(`unexpected file reported by a shard: ${file}`);
}

const totals = results.reduce(
  (sum, report) => ({
    tests: sum.tests + report.tests,
    pass: sum.pass + report.pass,
    skipped: sum.skipped + report.skipped,
  }),
  { tests: 0, pass: 0, skipped: 0 },
);

for (const report of results) {
  console.log(
    `shard ${report.shard}/${report.total}: ${report.files.length} files, ${report.tests} tests, ${report.pass} passed, ${report.skipped} skipped`,
  );
}
console.log(
  `TEST_SHARD_TOTAL files=${allFiles.length} covered=${covered.size} shards=${results.length}/${args.total} tests=${totals.tests} pass=${totals.pass} skipped=${totals.skipped}`,
);

if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = results.map(
    (report) =>
      `| ${report.shard}/${report.total} | ${report.files.length} | ${report.tests} | ${report.pass} | ${report.skipped} |`,
  );
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      "### Test shard summary",
      "",
      "| Shard | Files | Tests | Passed | Skipped |",
      "| --- | ---: | ---: | ---: | ---: |",
      ...rows,
      "",
      `Total: ${allFiles.length} server test files, ${totals.tests} tests, ${totals.pass} passed, ${totals.skipped} skipped.`,
      "",
    ].join("\n"),
  );
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`TEST_SHARD_CHECK FAILED: ${problem}`);
  process.exitCode = 1;
} else {
  console.log(`TEST_SHARD_CHECK PASS: ${allFiles.length} files, ${totals.tests} tests, ${totals.pass} passed`);
}
