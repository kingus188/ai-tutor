import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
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

test("a new Node process restores a conversation and resumes an admitted turn after SIGKILL", { timeout: 30000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ai-tutor-durable-"));
  const children = new Set<ReturnType<typeof fork>>();
  t.after(async () => {
    for (const child of children) { child.kill("SIGKILL"); await once(child, "exit"); }
    // mkdtemp returned this exact path; it contains only this test's database.
    assert.equal(resolve(directory).startsWith(resolve(tmpdir()) + "/ai-tutor-durable-"), true);
    await rm(directory, { recursive: true, force: true });
  });
  const env = {
    ...process.env, DURABLE_TEST_DB: join(directory, "auth.sqlite"),
    DURABLE_TEST_SECRET: randomBytes(32).toString("hex"),
    DURABLE_TEST_PASSWORD: `Test-${randomBytes(18).toString("hex")}!A7`,
  };
  async function worker(phase: string, id?: string, crash = false): Promise<Result> {
    const child = fork(new URL("./fixtures/durable-worker.ts", import.meta.url), [phase], {
      execArgv: ["--import", "tsx"], silent: true,
      env: { ...env, ...(id ? { DURABLE_TEST_CONVERSATION: id } : {}) },
    });
    children.add(child);
    let output = "";
    child.stdout?.on("data", (chunk) => { output += chunk; });
    child.stderr?.on("data", (chunk) => { output += chunk; });
    return new Promise<Result>((resolveResult, reject) => {
      let result: Result | undefined;
      child.once("message", (message) => { result = message as Result; if (crash) child.kill("SIGKILL"); });
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        children.delete(child);
        if (!result || (crash ? signal !== "SIGKILL" : code !== 0)) return reject(new Error(`Durable worker ${phase} failed: ${code}/${signal}\n${output}`));
        resolveResult(result);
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
  assert.equal(continued.inputs, 2);

  const crashed = await worker("crash", seed.id, true);
  assert.equal(crashed.text, "未完成");
  const resumed = await worker("resume", seed.id);
  assert.deepEqual(resumed.before, continued.after);
  assert.equal(resumed.after.messages.length, 6);
  assert.equal(resumed.after.messages.at(-2)!.content, "中断的追问");
  assert.equal(resumed.after.messages.at(-1)!.content, "answer:resume");
  assert.equal(resumed.text, "answer:resume");
  assert.equal(resumed.inputs, 3, "resume reuses the admitted receipt rather than adding another input");
  assert.equal(resumed.pending, 0);
  assert.equal(resumed.interruptedInputs, 1, "the crashed user input is placed exactly once");
});
