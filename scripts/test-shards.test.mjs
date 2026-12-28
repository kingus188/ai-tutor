import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_WEIGHT_MS,
  FILE_OVERHEAD_MS,
  S3_TEST_FILES,
  filesForShard,
  listServerTestFiles,
  loadShardWeights,
  shardNeedsS3,
} from "../.github/scripts/test-shards.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverDir = join(root, "apps", "server");

test("packs every server test file into exactly one deterministic shard", () => {
  const allFiles = listServerTestFiles(serverDir);
  assert.ok(allFiles.length > 0);
  const seen = new Map();
  for (let shard = 1; shard <= 4; shard += 1) {
    const files = filesForShard(allFiles, shard, 4);
    assert.ok(files.length > 0, `shard ${shard} must not be empty`);
    assert.deepEqual(files, [...files].sort(), "shard files must be sorted");
    assert.deepEqual(filesForShard(allFiles, shard, 4), files, "partition must be deterministic");
    for (const file of files) {
      assert.ok(!seen.has(file), `${file} appears in shards ${seen.get(file)} and ${shard}`);
      seen.set(file, shard);
    }
  }
  assert.deepEqual([...seen.keys()].sort(), allFiles);
});

test("places the heaviest files on the least loaded shard", () => {
  const files = ["a", "b", "c", "d", "e"];
  const weights = { a: 50000, b: 40000, c: 30000, d: 20000, e: 10000 };
  assert.deepEqual(filesForShard(files, 1, 3, weights), ["a"]);
  assert.deepEqual(filesForShard(files, 2, 3, weights), ["b", "e"]);
  assert.deepEqual(filesForShard(files, 3, 3, weights), ["c", "d"]);
});

test("includes files missing from the weights map with the default weight", () => {
  const files = ["known.test.ts", "new.test.ts"];
  const weights = { "known.test.ts": DEFAULT_WEIGHT_MS + 10000 };
  assert.deepEqual(filesForShard(files, 1, 2, weights), ["known.test.ts"]);
  assert.deepEqual(filesForShard(files, 2, 2, weights), ["new.test.ts"]);
});

test("rejects invalid shard arguments", () => {
  assert.throws(() => filesForShard(["a"], 0, 2, {}), /Invalid shard/);
  assert.throws(() => filesForShard(["a"], 1, 0, {}), /Invalid shard total/);
});

test("keeps the checked-in weights valid and balanced across four shards", () => {
  const weights = loadShardWeights();
  for (const [file, weight] of Object.entries(weights)) {
    assert.ok(file.startsWith("test/") && file.endsWith(".test.ts"), file);
    assert.ok(Number.isFinite(weight) && weight >= 0, `invalid weight for ${file}`);
  }
  const allFiles = listServerTestFiles(serverDir);
  const loads = [];
  for (let shard = 1; shard <= 4; shard += 1) {
    const files = filesForShard(allFiles, shard, 4, weights);
    loads.push(files.reduce((sum, file) => sum + (weights[file] ?? DEFAULT_WEIGHT_MS) + FILE_OVERHEAD_MS, 0));
  }
  const spread = Math.max(...loads) - Math.min(...loads);
  assert.ok(spread < 10000, `shard weight spread is ${spread}ms; refresh test-shard-weights.json`);
});

test("only shards that contain S3-backed test files need MinIO", () => {
  const allFiles = listServerTestFiles(serverDir);
  for (const file of S3_TEST_FILES) assert.ok(allFiles.includes(file), `${file} is missing from apps/server/test`);
  const s3Shards = [];
  for (let shard = 1; shard <= 4; shard += 1) {
    const files = filesForShard(allFiles, shard, 4);
    const expected = files.some((file) => S3_TEST_FILES.includes(file));
    assert.equal(shardNeedsS3(files), expected);
    if (expected) s3Shards.push(shard);
  }
  assert.ok(s3Shards.length >= 1, "at least one shard must start MinIO");
});

test("--needs-s3 reports the same shard selection as the shard files", () => {
  const script = join(root, ".github", "scripts", "run-server-tests.mjs");
  const allFiles = listServerTestFiles(serverDir);
  for (let shard = 1; shard <= 4; shard += 1) {
    const output = execFileSync(
      process.execPath,
      [script, "--shard", String(shard), "--total", "4", "--needs-s3"],
      { encoding: "utf8" },
    ).trim();
    assert.equal(output, shardNeedsS3(filesForShard(allFiles, shard, 4)) ? "true" : "false");
  }
});
