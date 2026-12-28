// Shared discovery and duration-weighted sharding for CI server test jobs.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Per-file durations are measured from the CI TAP duration_ms sums. Refresh
// them when shard balance drifts; files missing from the weights file still
// participate with DEFAULT_WEIGHT_MS.
const WEIGHTS_URL = new URL("./test-shard-weights.json", import.meta.url);
export const DEFAULT_WEIGHT_MS = 5000;
export const FILE_OVERHEAD_MS = 1500;
export const S3_TEST_FILES = ["test/object-store.test.ts", "test/sqlite-import.test.ts"];

let cachedWeights;

export function loadShardWeights() {
  if (!cachedWeights) {
    const weights = JSON.parse(readFileSync(WEIGHTS_URL, "utf8"));
    for (const [file, weight] of Object.entries(weights)) {
      if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0) {
        throw new Error(`Invalid shard weight for ${file}: ${weight}`);
      }
    }
    cachedWeights = weights;
  }
  return cachedWeights;
}

/** Sorted paths relative to apps/server, matching the old test/*.test.ts glob. */
export function listServerTestFiles(serverDir) {
  return readdirSync(join(serverDir, "test"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => `test/${entry.name}`)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Deterministic longest-processing-time packing: heaviest files go to the
 * least loaded shard, so new test files are included automatically without
 * maintaining manual shard lists.
 */
export function filesForShard(files, shard, total, weights = loadShardWeights()) {
  if (!Number.isInteger(total) || total < 1) throw new Error(`Invalid shard total: ${total}`);
  if (!Number.isInteger(shard) || shard < 1 || shard > total) {
    throw new Error(`Invalid shard ${shard}/${total}`);
  }
  const loads = Array.from({ length: total }, () => 0);
  const shards = Array.from({ length: total }, () => []);
  const items = files
    .map((file) => ({
      file,
      weight: (Object.hasOwn(weights, file) ? weights[file] : DEFAULT_WEIGHT_MS) + FILE_OVERHEAD_MS,
    }))
    .sort((a, b) => b.weight - a.weight || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  for (const item of items) {
    let target = 0;
    for (let i = 1; i < total; i += 1) {
      if (loads[i] < loads[target]) target = i;
    }
    shards[target].push(item.file);
    loads[target] += item.weight;
  }
  return [...shards[shard - 1]].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function shardNeedsS3(files) {
  return files.some((file) => S3_TEST_FILES.includes(file));
}
