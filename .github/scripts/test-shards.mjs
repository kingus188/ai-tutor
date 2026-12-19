// Shared discovery and round-robin sharding for CI server test jobs.
import { readdirSync } from "node:fs";
import { join } from "node:path";

/** Sorted paths relative to apps/server, matching the old test/*.test.ts glob. */
export function listServerTestFiles(serverDir) {
  return readdirSync(join(serverDir, "test"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => `test/${entry.name}`)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Round-robin over the sorted list so a new test file is included automatically
 * without maintaining manual shard lists.
 */
export function filesForShard(files, shard, total) {
  if (!Number.isInteger(total) || total < 1) throw new Error(`Invalid shard total: ${total}`);
  if (!Number.isInteger(shard) || shard < 1 || shard > total) {
    throw new Error(`Invalid shard ${shard}/${total}`);
  }
  return files.filter((_, index) => index % total === shard - 1);
}
