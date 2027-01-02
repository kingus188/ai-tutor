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
// Server tests live recursively under apps/server/test and must use the
// *.test.ts convention. Other test-like names fail loudly instead of being
// silently skipped by both local npm test and the CI shards.
export const SERVER_TEST_SUFFIX = ".test.ts";
const TEST_LIKE_NAME = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/;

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

/** Sorted paths relative to apps/server, using forward slashes. */
export function listServerTestFiles(serverDir) {
  const testDir = join(serverDir, "test");
  const files = [];
  const visit = (dir, prefix) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        visit(join(dir, entry.name), relative);
      } else if (entry.isFile()) {
        if (relative.endsWith(SERVER_TEST_SUFFIX)) {
          files.push(`test/${relative}`);
        } else if (TEST_LIKE_NAME.test(entry.name)) {
          throw new Error(
            `Unsupported server test file "test/${relative}": expected *${SERVER_TEST_SUFFIX}; ` +
              "update test discovery and the server test script together",
          );
        }
      }
    }
  };
  visit(testDir, "");
  if (files.length === 0) {
    throw new Error(`No *${SERVER_TEST_SUFFIX} files discovered under ${testDir}`);
  }
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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
