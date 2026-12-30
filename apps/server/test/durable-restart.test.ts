import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ConversationDetail } from "@ai-tutor/shared";

interface Result {
  id: string;
  text: string;
  before: ConversationDetail;
  after: ConversationDetail;
  prompt: unknown;
  inputs: number;
  pending: number;
  interruptedInputs: number;
}

test("durable restart recovery", { concurrency: true }, async (t) => {
  await Promise.all([false, true].map((shared) => t.test(
    `a new process restores ${shared ? "shared" : "inline"} originals and resumes one admitted input after SIGKILL`,
    { timeout: 30_000 },
    (t) => runCase(shared, t),
  )));
});

async function runCase(shared: boolean, t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "agent-durable-restart-"));
  const children = new Set<ReturnType<typeof fork>>();
  t.after(async () => {
    for (const child of children) { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; }
    await rm(directory, { recursive: true, force: true });
  });
  async function worker(phase: string, id?: string, crash = false): Promise<Result> {
    const child = fork(new URL("./fixtures/durable-worker.ts", import.meta.url), [phase], {
      execArgv: ["--import", "tsx"], silent: true,
      env: { ...process.env, DURABLE_TEST_DB: join(directory, "pgdata"), DURABLE_TEST_CONVERSATION: id, DURABLE_SHARED: shared ? '1' : '0' },
    });
    children.add(child);
    let output = "";
    child.stdout?.on("data", (chunk) => { output += chunk; });
    child.stderr?.on("data", (chunk) => { output += chunk; });
    return new Promise<Result>((resolve, reject) => {
      let result: Result | undefined;
      child.once("message", (message) => { result = message as Result; if (crash) child.kill("SIGKILL"); });
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        children.delete(child);
        if (!result || (crash ? signal !== "SIGKILL" : code !== 0)) reject(new Error(`Worker ${phase} failed: ${code}/${signal}\n${output}`));
        else resolve(result);
      });
    });
  }
  const seed = await worker("seed");
  assert.equal(seed.after.messages.length, 2);
  assert.equal(seed.inputs, 1);
  const continued = await worker("continue", seed.id);
  assert.deepEqual(continued.before, seed.after);
  assert.equal(continued.after.messages.length, 4);
  assert.match(JSON.stringify(continued.prompt), /原题.*answer:seed.*继续追问/s);
  assert.match(JSON.stringify(continued.prompt), /image\/png/);
  const crashed = await worker("crash", seed.id, true);
  assert.equal(crashed.text, "未完成");
  const resumed = await worker("resume", seed.id);
  assert.deepEqual(resumed.before, continued.after);
  assert.equal(resumed.after.messages.length, 6);
  assert.equal(resumed.after.messages.at(-2)!.content, "中断的追问");
  assert.equal(resumed.after.messages.at(-1)!.content, "answer:resume");
  assert.equal(resumed.text, "answer:resume");
  assert.ok(JSON.stringify(resumed.prompt).includes("iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg=="));
  assert.equal(resumed.inputs, 3);
  assert.equal(resumed.pending, 0);
  assert.equal(resumed.interruptedInputs, 1);
}
