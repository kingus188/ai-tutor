import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { filesForShard, listServerTestFiles } from "../.github/scripts/test-shards.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverDir = join(root, "apps", "server");
const verifier = join(root, ".github", "scripts", "verify-test-shards.mjs");
const TOTAL = 4;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makeReports({ total = TOTAL, allFiles = listServerTestFiles(serverDir) } = {}) {
  const reports = {};
  for (let shard = 1; shard <= total; shard += 1) {
    const files = filesForShard(allFiles, shard, total);
    reports[`test-shard-${shard}.json`] = {
      shard,
      total,
      files,
      discoveredFiles: allFiles.length,
      hasSummary: true,
      tests: files.length,
      pass: files.length,
      fail: 0,
      skipped: 0,
      cancelled: 0,
      exitCode: 0,
      signal: null,
    };
  }
  return reports;
}

function runVerifier(reports, total = TOTAL) {
  const dir = mkdtempSync(join(tmpdir(), "ai-tutor-shard-verify-"));
  try {
    const reportsDir = join(dir, "reports");
    mkdirSync(reportsDir);
    for (const [name, value] of Object.entries(reports)) {
      writeFileSync(join(reportsDir, name), typeof value === "string" ? value : JSON.stringify(value, null, 2));
    }
    const result = spawnSync(process.execPath, [verifier, "--reports", reportsDir, "--total", String(total)], {
      encoding: "utf8",
    });
    assert.equal(result.error, undefined);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertRejected(result, pattern) {
  assert.notEqual(result.status, 0, `expected rejection; stdout=${result.stdout}`);
  assert.match(result.stderr, pattern);
}

test("accepts a complete set of consistent shard reports", () => {
  const allFiles = listServerTestFiles(serverDir);
  const result = runVerifier(makeReports());
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    new RegExp(`TEST_SHARD_CHECK PASS: ${allFiles.length} files, ${allFiles.length} tests, ${allFiles.length} passed`),
  );
  assert.match(
    result.stdout,
    new RegExp(`TEST_SHARD_TOTAL files=${allFiles.length} covered=${allFiles.length} shards=4/4`),
  );
});

test("accepts many parameterized test cases in one file without treating them as duplicates", () => {
  const reports = makeReports();
  const shard1 = reports["test-shard-1.json"];
  shard1.tests = 250;
  shard1.pass = 250;
  const otherTests = Object.entries(reports)
    .filter(([name]) => name !== "test-shard-1.json")
    .reduce((sum, [, report]) => sum + report.tests, 0);
  const result = runVerifier(reports);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`tests=${otherTests + 250} pass=${otherTests + 250} skipped=0`));
});

test("rejects an empty reports directory", () => {
  const result = runVerifier({});
  assertRejected(result, /missing report for shard 1/);
  assert.match(result.stderr, /missing report for shard 4/);
  assert.doesNotMatch(result.stdout, /TEST_SHARD_CHECK PASS/);
});

test("rejects an empty report file", () => {
  const reports = makeReports();
  reports["test-shard-1.json"] = "";
  const result = runVerifier(reports);
  assertRejected(result, /shard 1: unreadable report/);
});

test("rejects an empty report object", () => {
  const reports = makeReports();
  reports["test-shard-1.json"] = {};
  const result = runVerifier(reports);
  assertRejected(result, /shard 1: no tests executed/);
  assert.match(result.stderr, /shard 1: test runner summary missing/);
  assert.match(result.stderr, /shard 1: invalid counts/);
});

test("rejects a report with no executed tests", () => {
  const reports = makeReports();
  const shard = reports["test-shard-2.json"];
  shard.tests = 0;
  shard.pass = 0;
  const result = runVerifier(reports);
  assertRejected(result, /shard 2: no tests executed/);
});

test("rejects a shard report that omits a test file", () => {
  const reports = makeReports();
  const shard = reports["test-shard-1.json"];
  const [removed] = shard.files;
  shard.files = shard.files.slice(1);
  shard.tests = shard.files.length;
  shard.pass = shard.files.length;
  const result = runVerifier(reports);
  assertRejected(result, /shard 1: files do not match the expected partition/);
  assert.match(result.stderr, new RegExp(`test file not covered by any shard: ${escapeRegExp(removed)}`));
});

test("rejects duplicate coverage inside one shard", () => {
  const reports = makeReports();
  const shard = reports["test-shard-1.json"];
  shard.files = [shard.files[0], ...shard.files];
  shard.tests = shard.files.length;
  shard.pass = shard.files.length;
  const result = runVerifier(reports);
  assertRejected(result, /shard 1: files do not match the expected partition/);
  assert.match(result.stderr, /duplicate coverage of/);
});

test("rejects duplicate coverage across shards", () => {
  const reports = makeReports();
  const shard1 = reports["test-shard-1.json"];
  const shard2 = reports["test-shard-2.json"];
  const moved = shard2.files[0];
  shard1.files = [...shard1.files, moved].sort();
  shard1.tests = shard1.files.length;
  shard1.pass = shard1.files.length;
  const result = runVerifier(reports);
  assertRejected(
    result,
    new RegExp(`duplicate coverage of ${escapeRegExp(moved)} in shards 1 and 2`),
  );
});

test("rejects swapped files even when shard file counts and totals match", () => {
  const reports = makeReports();
  const shard1 = reports["test-shard-1.json"];
  const shard2 = reports["test-shard-2.json"];
  [shard1.files[0], shard2.files[0]] = [shard2.files[0], shard1.files[0]];
  shard1.files.sort();
  shard2.files.sort();
  shard1.tests = shard1.files.length;
  shard1.pass = shard1.files.length;
  shard2.tests = shard2.files.length;
  shard2.pass = shard2.files.length;
  const result = runVerifier(reports);
  assertRejected(result, /shard 1: files do not match the expected partition/);
  assert.match(result.stderr, /shard 2: files do not match the expected partition/);
  assert.doesNotMatch(result.stderr, /duplicate coverage/);
  assert.doesNotMatch(result.stderr, /not covered by any shard/);
  assert.doesNotMatch(result.stderr, /unexpected file reported/);
});

test("rejects a missing shard report", () => {
  const reports = makeReports();
  delete reports["test-shard-4.json"];
  const result = runVerifier(reports);
  assertRejected(result, /missing report for shard 4/);
  assert.match(result.stderr, /test file not covered by any shard/);
});

test("rejects a corrupted report", () => {
  const reports = makeReports();
  reports["test-shard-3.json"] = '{"shard": 3, "total": ';
  const result = runVerifier(reports);
  assertRejected(result, /shard 3: unreadable report/);
});

test("rejects failed tests even when the shard exits zero", () => {
  const reports = makeReports();
  const shard = reports["test-shard-2.json"];
  shard.tests = shard.files.length + 1;
  shard.pass = shard.files.length;
  shard.fail = 1;
  const result = runVerifier(reports);
  assertRejected(result, /shard 2: fail=1 cancelled=0/);
});

test("rejects a non-zero shard exit code", () => {
  const reports = makeReports();
  reports["test-shard-1.json"].exitCode = 1;
  const result = runVerifier(reports);
  assertRejected(result, /shard 1: exitCode=1 signal=null/);
});

test("rejects unexpected skipped tests", () => {
  const reports = makeReports();
  const shard = reports["test-shard-3.json"];
  shard.tests = shard.files.length + 1;
  shard.pass = shard.files.length;
  shard.skipped = 1;
  const result = runVerifier(reports);
  assertRejected(result, /shard 3: skipped=1/);
  assert.match(result.stderr, /shard 3: tests=.* but pass=/);
});

test("rejects a skipped marker even when pass equals tests", () => {
  const reports = makeReports();
  reports["test-shard-3.json"].skipped = 1;
  const result = runVerifier(reports);
  assertRejected(result, /shard 3: skipped=1 \(no test may be skipped\)/);
});

test("rejects reports from an older runner or stale discovery", () => {
  {
    const reports = makeReports();
    delete reports["test-shard-1.json"].discoveredFiles;
    const result = runVerifier(reports);
    assertRejected(result, /shard 1: discoveredFiles=undefined/);
  }
  {
    const allFiles = listServerTestFiles(serverDir);
    const reports = makeReports();
    reports["test-shard-2.json"].discoveredFiles = allFiles.length - 1;
    const result = runVerifier(reports);
    assertRejected(result, /shard 2: discoveredFiles=/);
  }
  {
    const reports = makeReports();
    reports["test-shard-1.json"].total = 3;
    const result = runVerifier(reports);
    assertRejected(result, /shard 1: report is for 1\/3/);
  }
  {
    const allFiles = listServerTestFiles(serverDir);
    const staleFiles = allFiles.slice(0, -1);
    const reports = makeReports({ allFiles: staleFiles });
    const result = runVerifier(reports);
    assertRejected(result, /test file not covered by any shard:/);
  }
});
