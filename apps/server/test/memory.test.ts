import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { MemoryService } from "../src/modules/tutoring/memory.service";
import { memoryPlanSchema } from "../src/modules/tutoring/memory.schema";
import { seedLegacyHidden, testDatabase, testRepository } from "./support/database";

for (const action of ["delete", "correct", "concurrent-delete"] as const) {
  test(`manual ${action} during the main answer prevents later learning from that admitted turn`, async (t) => {
    const f = await fixture(t),
      source = await f.saved();
    if (action !== "concurrent-delete")
      await f.repo.apply(
        owner,
        source,
        memoryPlanSchema.parse([addition]),
        await f.repo.snapshot(owner),
      );
    let [item] = await f.repo.list(owner);
    f.output(async () =>
      item ? JSON.stringify([item.id]) : JSON.stringify([addition]),
    );
    let finish!: () => void;
    f.model.doStream = async () => ({
      stream: new ReadableStream({
        start(c) {
          c.enqueue({ type: "text-start", id: "a" });
          c.enqueue({ type: "text-delta", id: "a", delta: "first output" });
          finish = () => {
            c.enqueue({ type: "text-end", id: "a" });
            c.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: undefined },
              usage,
            });
            c.close();
          };
        },
      }),
    });
    const response = await f.request("/chat", "POST", {
      messages: [{ role: "user", content: "我喜欢分步讲解" }],
    });
    const reader = response.body!.getReader();
    await reader.read();
    if (action === "concurrent-delete") {
      // One owner runs one admitted turn at a time (#71), but an earlier turn's
      // post-answer learning may still land while this answer is streaming.
      await f.repo.apply(
        owner,
        await f.saved(),
        memoryPlanSchema.parse([addition]),
        await f.repo.snapshot(owner),
      );
      [item] = await f.repo.list(owner);
    }
    const mutation = await f.request(
      "/memories/" + item.id,
      action !== "correct" ? "DELETE" : "PUT",
      action !== "correct"
        ? { version: 1 }
        : { version: 1, content: "更正内容", kind: "fact" },
    );
    assert.equal(mutation.status, 200);
    const calls = f.model.doGenerateCalls.length;
    f.output(async () => JSON.stringify([addition]));
    finish();
    let text = "";
    const decoder = new TextDecoder();
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      text += decoder.decode(part.value, { stream: true });
    }
    assert.match(text, /event: done\ndata: .*"memoryStatus":"unavailable"/);
    assert.equal(
      f.model.doGenerateCalls.length,
      calls,
      "stale snapshot is rejected before another model call",
    );
    assert.deepEqual(
      (await f.repo.list(owner)).map((value) => value.content),
      action !== "correct" ? [] : ["更正内容"],
    );
    assert.equal(
      (
        await f.conversations.detail(
          owner,
          response.headers.get("X-Conversation-Id")!,
        )
      ).messages.length,
      2,
    );
  });
}

const owner = "student-secret-a";
const usage = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const addition = {
  action: "add",
  content: "喜欢分步讲解",
  kind: "fact",
  sourceQuote: "喜欢分步讲解",
};

test("legacy hidden history invalidates source memories and rejects late extraction while keeping manual corrections", async (t) => {
  const f = await fixture(t);
  const source = await f.saved();
  await f.repo.apply(
    owner,
    source,
    [addition] as Parameters<typeof f.repo.apply>[2],
    await f.repo.snapshot(owner),
  );
  const manualSource = await f.saved("我喜欢分步讲解，也喜欢图示");
  await f.repo.apply(
    owner,
    manualSource,
    [
      { ...addition, content: "喜欢图示", sourceQuote: "喜欢图示" },
    ] as Parameters<typeof f.repo.apply>[2],
    await f.repo.snapshot(owner),
  );
  const manual = (await f.repo.list(owner)).find(
    (item) => item.content === "喜欢图示",
  )!;
  await f.repo.correct(owner, manual.id, {
    content: "用户确认的偏好",
    kind: "fact",
    version: manual.version,
  });
  const lateSource = await f.saved("我喜欢分步讲解，需要慢一点");
  const snapshot = await f.repo.snapshot(owner);
  const before = (await f.db.one<any>(
    "SELECT count(*) AS n FROM agent_memories",
  ))!.n;
  for (const item of [source, manualSource, lateSource]) {
    await seedLegacyHidden(f.db, item.conversationId);
  }
  const remaining = await f.repo.list(owner);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].provenance, "user-correction");
  assert.equal(
    (await f.db.one<any>("SELECT count(*) AS n FROM agent_memories"))!.n,
    before,
  );
  await assert.rejects(
    () => f.repo.source(owner, source.conversationId, source.position),
    { code: "CONVERSATION_NOT_FOUND" },
  );
  await assert.rejects(() =>
    f.repo.apply(
      owner,
      lateSource,
      [addition] as Parameters<typeof f.repo.apply>[2],
      snapshot,
    ),
  );
});

async function fixture(t: TestContext) {
  const { db, conversations } = await testRepository(t);
  const repo = conversations.memories;
  let output: () => Promise<string> = async () => JSON.stringify([addition]);
  const model = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: await output() }],
      finishReason: { unified: "stop", raw: undefined },
      usage,
      warnings: [],
    }),
    doStream: async () => ({
      stream: new ReadableStream({
        start(c) {
          c.enqueue({ type: "text-start", id: "a" });
          c.enqueue({ type: "text-delta", id: "a", delta: "answer" });
          c.enqueue({ type: "text-end", id: "a" });
          c.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage,
          });
          c.close();
        },
      }),
    }),
  });
  const memory = new MemoryService(model, repo),
    app = createApp({ model, conversations, streamEventFlushMs: 0 });
  const request = (
    path: string,
    method = "GET",
    body?: unknown,
    scope = owner,
  ) =>
    app.request("/api/v1/tutoring" + path, {
      method,
      headers: {
        "X-Agent-Owner": scope,
        Accept: "text/event-stream",
        "Content-Type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const saved = async (content = "我喜欢分步讲解", scope = owner) => {
    const turn = await conversations.begin(scope, {
      messages: [
        { role: "user", content, image: "data:image/png;base64,c2VjcmV0" },
      ],
    });
    await turn.complete("saved answer");
    turn.release();
    return await repo.source(scope, turn.id);
  };
  return {
    db,
    conversations,
    repo,
    memory,
    model,
    request,
    saved,
    output: (next: () => Promise<string>) => {
      output = next;
    },
  };
}

test("completed text extraction excludes images and owner; processed sources cannot resurrect deleted memories", async (t) => {
  const f = await fixture(t),
    source = await f.saved(),
    signal = new AbortController().signal;
  assert.equal(
    await f.memory.learn(owner, source.conversationId, 0, signal),
    "updated",
  );
  assert.equal(f.model.doGenerateCalls[0].maxOutputTokens, undefined);
  const prompt = JSON.stringify(f.model.doGenerateCalls[0].prompt);
  assert.match(prompt, /saved answer/);
  assert.match(prompt, /我喜欢分步讲解/);
  assert.doesNotMatch(
    prompt,
    /data:image|c2VjcmV0|student-secret|studentContext|displayName/,
  );
  assert.equal(
    f.model.doGenerateCalls[0].providerOptions?.aiTutor.operation,
    "memory",
  );
  const [item] = await f.repo.list(owner);
  assert.equal(item.kind, "fact");
  assert.equal(item.sourceQuote, addition.sourceQuote);
  await f.repo.remove(owner, item.id, item.version);
  assert.equal(
    await f.memory.learn(owner, source.conversationId, 0, signal),
    "unchanged",
  );
  assert.deepEqual(await f.repo.list(owner), []);
  assert.equal(f.model.doGenerateCalls.length, 1);
  const empty = await f.saved("new source");
  f.output(async () => "[]");
  await f.memory.learn(owner, empty.conversationId, 0, signal);
  await f.memory.learn(owner, empty.conversationId, 0, signal);
  assert.equal(f.model.doGenerateCalls.length, 2);
});

test("memory API enforces owner, correction versions and tombstones", async (t) => {
  const f = await fixture(t),
    source = await f.saved();
  await f.repo.apply(
    owner,
    source,
    memoryPlanSchema.parse([addition]),
    await f.repo.snapshot(owner),
  );
  const [item] = await f.repo.list(owner);
  assert.deepEqual(
    await (await f.request("/memories", "GET", undefined, "other")).json(),
    [],
  );
  for (const method of ["PUT", "DELETE"])
    assert.equal(
      (
        await f.request(
          "/memories/" + item.id,
          method,
          { content: "changed", kind: "fact", version: 1 },
          "other",
        )
      ).status,
      404,
    );
  const response = await f.request("/memories/" + item.id, "PUT", {
    content: "更喜欢简洁",
    kind: "fact",
    version: 1,
    owner: "other",
  });
  assert.equal(response.status, 200);
  const changed = await response.json();
  assert.equal(changed.provenance, "user-correction");
  assert.equal(changed.sourceQuote, null);
  assert.equal(changed.version, 2);
  assert.equal(
    (await f.request("/memories/" + item.id, "DELETE", { version: 1 })).status,
    409,
  );
  assert.equal(
    (await f.request("/memories/" + item.id, "DELETE", { version: 2 })).status,
    200,
  );
  assert.equal(
    (await f.db.one<any>("SELECT content FROM agent_memories WHERE id=$1", [
      item.id,
    ]))!.content,
    "",
  );
  assert.equal(
    (await f.request("/memories/bad", "DELETE", { version: 1 })).status,
    400,
  );
});

test("manual corrections and deletions beat delayed extraction including add operations", async (t) => {
  const f = await fixture(t),
    source = await f.saved();
  await f.repo.apply(
    owner,
    source,
    memoryPlanSchema.parse([addition]),
    await f.repo.snapshot(owner),
  );
  const [item] = await f.repo.list(owner),
    next = await f.saved("喜欢详细解释");
  let release!: (value: string) => void;
  f.output(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const pending = f.memory.learn(
    owner,
    next.conversationId,
    0,
    new AbortController().signal,
  );
  await new Promise((resolve) => setImmediate(resolve));
  await f.repo.correct(owner, item.id, {
    content: "用户更正",
    kind: "fact",
    version: 1,
  });
  release(
    JSON.stringify([
      { ...addition, content: "旧推断", sourceQuote: "喜欢详细解释" },
    ]),
  );
  await assert.rejects(pending, /记忆已变更/);
  assert.equal((await f.repo.list(owner))[0].content, "用户更正");
  const snapshot = await f.repo.snapshot(owner);
  await f.repo.remove(owner, item.id, 2);
  await assert.rejects(
    async () =>
      await f.repo.apply(
        owner,
        next,
        memoryPlanSchema.parse([{ ...addition, sourceQuote: "喜欢详细解释" }]),
        snapshot,
      ),
    /记忆已变更/,
  );
});

test("selection uses only owned, relevant, unchanged candidates", async (t) => {
  const f = await fixture(t),
    source = await f.saved();
  await f.repo.apply(
    owner,
    source,
    memoryPlanSchema.parse([addition]),
    await f.repo.snapshot(owner),
  );
  const [item] = await f.repo.list(owner),
    foreign = await f.saved("我喜欢分步讲解", "other");
  await f.repo.apply(
    "other",
    foreign,
    memoryPlanSchema.parse([addition]),
    await f.repo.snapshot("other"),
  );
  const [other] = await f.repo.list("other");
  f.output(async () => JSON.stringify([item.id, other.id]));
  const selected = await f.memory.select(
    owner,
    "question",
    new AbortController().signal,
  );
  assert.deepEqual(
    selected.map((value) => value.id),
    [item.id],
  );
  assert.doesNotMatch(
    JSON.stringify(f.model.doGenerateCalls[0].prompt),
    new RegExp(other.id),
  );
  let release!: (text: string) => void;
  f.output(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const pending = f.memory.select(
    owner,
    "question",
    new AbortController().signal,
  );
  await new Promise((resolve) => setImmediate(resolve));
  await f.repo.remove(owner, item.id, item.version);
  release(JSON.stringify([item.id]));
  assert.deepEqual(await pending, []);
});

test("full-capacity Unicode candidates remain usable for selection and learning", async (t) => {
  const f = await fixture(t),
    signal = new AbortController().signal;
  for (let i = 0; i < 50; i++)
    await f.repo.apply(
      owner,
      await f.saved(),
      memoryPlanSchema.parse([
        { ...addition, content: String(i) + "😀".repeat(398) },
      ]),
      await f.repo.snapshot(owner),
    );
  const [item] = await f.repo.list(owner);
  f.output(async () => JSON.stringify([item.id]));
  assert.equal(
    (await f.memory.select(owner, "😀".repeat(2000), signal))[0].id,
    item.id,
  );
  f.output(async () => "[]");
  const source = await f.saved();
  assert.equal(
    await f.memory.learn(owner, source.conversationId, 0, signal),
    "unchanged",
  );
  assert.equal(f.model.doGenerateCalls.length, 2);
});

test("invalid evidence, malformed output and incomplete sources never create memories", async (t) => {
  const f = await fixture(t),
    source = await f.saved(),
    signal = new AbortController().signal;
  f.output(async () =>
    JSON.stringify([{ ...addition, sourceQuote: "not in source" }]),
  );
  await assert.rejects(
    f.memory.learn(owner, source.conversationId, 0, signal),
    /来源/,
  );
  f.output(async () => "not JSON");
  await assert.rejects(f.memory.learn(owner, source.conversationId, 0, signal));
  const partial = await f.conversations.begin(owner, {
    messages: [{ role: "user", content: "partial" }],
  });
  partial.release();
  await assert.rejects(
    f.memory.learn(owner, partial.id, 0, signal),
    /完整回合/,
  );
  assert.deepEqual(await f.repo.list(owner), []);
  assert.equal(await f.repo.processed(owner, source), false);
});

test("Unicode limits, source invalidation and active count are enforced", async (t) => {
  const f = await fixture(t);
  assert.equal(
    memoryPlanSchema.safeParse([{ ...addition, content: "😀".repeat(400) }])
      .success,
    true,
  );
  assert.equal(
    memoryPlanSchema.safeParse([{ ...addition, content: "😀".repeat(401) }])
      .success,
    false,
  );
  const invalid = await f.saved();
  await f.repo.apply(
    owner,
    invalid,
    memoryPlanSchema.parse([addition]),
    await f.repo.snapshot(owner),
  );
  await f.db.run(
    "UPDATE agent_messages SET content='changed' WHERE conversation_id=$1 AND role='user'",
    [invalid.conversationId],
  );
  assert.deepEqual(await f.repo.list(owner), []);
  for (let i = 0; i < 50; i++)
    await f.repo.apply(
      owner,
      await f.saved(),
      memoryPlanSchema.parse([{ ...addition, content: String(i) }]),
      await f.repo.snapshot(owner),
    );
  const source = await f.saved();
  await assert.rejects(
    async () =>
      await f.repo.apply(
        owner,
        source,
        memoryPlanSchema.parse([addition]),
        await f.repo.snapshot(owner),
      ),
    /已满/,
  );
  assert.equal(await f.repo.processed(owner, source), false);
  assert.equal((await f.repo.list(owner)).length, 50);
});

test("memory failures preserve saved history and done; next chat receives selected context", async (t) => {
  const f = await fixture(t);
  f.output(async () => {
    throw new Error("model quota exhausted");
  });
  const response = await f.request("/chat", "POST", {
    messages: [{ role: "user", content: "我喜欢分步讲解" }],
    studentContext: { displayName: "profile-canary" },
  });
  assert.match(
    await response.text(),
    /event: done\ndata: .*"memoryStatus":"unavailable"/,
  );
  const cid = response.headers.get("X-Conversation-Id")!;
  assert.equal((await f.conversations.detail(owner, cid)).messages.length, 2);
  assert.equal(
    (
      await f.conversations.executions.detail(
        owner,
        response.headers.get("X-Execution-Id")!,
      )
    ).status,
    "completed",
  );
  const source = await f.repo.source(owner, cid);
  await f.repo.apply(
    owner,
    source,
    memoryPlanSchema.parse([addition]),
    await f.repo.snapshot(owner),
  );
  const [item] = await f.repo.list(owner);
  let selection = true;
  f.output(async () => {
    if (selection) {
      selection = false;
      return JSON.stringify([item.id]);
    }
    return "[]";
  });
  const next = await f.request("/chat", "POST", {
    conversationId: cid,
    messages: [{ role: "user", content: "question" }],
  });
  assert.match(await next.text(), /event: done/);
  assert.match(JSON.stringify(f.model.doStreamCalls[1].prompt), /相关辅导记忆/);
  assert.doesNotMatch(
    JSON.stringify(f.model.doGenerateCalls.map((call) => call.prompt)),
    /profile-canary/,
  );
});

test("large sources are skipped and aborted extraction never applies output", async (t) => {
  const f = await fixture(t),
    source = await f.saved();
  await f.db.run(
    "UPDATE agent_messages SET content=$1 WHERE conversation_id=$2 AND role='assistant'",
    ["x".repeat(65536), source.conversationId],
  );
  assert.equal(
    await f.memory.learn(
      owner,
      source.conversationId,
      0,
      new AbortController().signal,
    ),
    "skipped",
  );
  assert.equal(f.model.doGenerateCalls.length, 0);
  const next = await f.saved(),
    controller = new AbortController();
  let release!: (value: string) => void;
  f.output(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const pending = f.memory.learn(
    owner,
    next.conversationId,
    0,
    controller.signal,
  );
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  release(JSON.stringify([addition]));
  await assert.rejects(pending);
  assert.deepEqual(await f.repo.list(owner), []);
});

test("learning for a legacy hidden conversation is skipped", async (t) => {
  const f = await fixture(t);
  const source = await f.saved();
  await seedLegacyHidden(f.db, source.conversationId);
  assert.equal(
    await f.memory.learn(
      owner,
      source.conversationId,
      source.position,
      AbortSignal.timeout(5000),
    ),
    "skipped",
  );
});

test("learning for a source hidden during extraction is skipped", async (t) => {
  const f = await fixture(t);
  const source = await f.saved();
  f.output(async () => {
    await seedLegacyHidden(f.db, source.conversationId);
    return JSON.stringify([addition]);
  });
  assert.equal(
    await f.memory.learn(
      owner,
      source.conversationId,
      source.position,
      AbortSignal.timeout(5000),
    ),
    "skipped",
  );
  assert.deepEqual(await f.repo.list(owner), []);
});

test("a learning pass queued behind another stops waiting when its turn is aborted", async (t) => {
  const f = await fixture(t);
  const first = await f.saved("我喜欢分步讲解"),
    second = await f.saved("我喜欢图示讲解");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  f.output(async () => {
    await gate;
    return "[]";
  });
  const earlier = f.memory.learn(
    owner,
    first.conversationId,
    first.position,
    AbortSignal.timeout(5000),
  );
  const stop = new AbortController();
  const queued = f.memory.learn(
    owner,
    second.conversationId,
    second.position,
    stop.signal,
  );
  stop.abort();
  await assert.rejects(queued);
  release();
  assert.equal(await earlier, "unchanged");
});

test("an aborted queued pass does not let a later pass overlap the running one", async (t) => {
  const f = await fixture(t);
  const sources = [
    await f.saved("我喜欢分步讲解"),
    await f.saved("我喜欢图示讲解"),
    await f.saved("我喜欢先讲思路"),
  ];
  let running = 0,
    overlapped = false;
  const gates: (() => void)[] = [];
  f.output(async () => {
    running++;
    if (running > 1) overlapped = true;
    await new Promise<void>((resolve) => gates.push(resolve));
    running--;
    return "[]";
  });
  const learn = (index: number, signal: AbortSignal) =>
    f.memory.learn(
      owner,
      sources[index].conversationId,
      sources[index].position,
      signal,
    );
  const first = learn(0, AbortSignal.timeout(5000));
  const stop = new AbortController();
  const second = learn(1, stop.signal);
  const third = learn(2, AbortSignal.timeout(5000));
  stop.abort();
  await assert.rejects(second);
  await new Promise((resolve) => setTimeout(resolve, 20));
  // The third pass is still queued behind the first, not running beside it.
  assert.equal(gates.length, 1);
  gates.shift()!();
  assert.equal(await first, "unchanged");
  while (!gates.length) await new Promise((resolve) => setTimeout(resolve, 5));
  gates.shift()!();
  assert.equal(await third, "unchanged");
  assert.equal(overlapped, false);
});

test("an already aborted pass does not wait for the earlier one", async (t) => {
  const f = await fixture(t);
  const first = await f.saved("我喜欢分步讲解"),
    second = await f.saved("我喜欢图示讲解");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  f.output(async () => {
    await gate;
    return "[]";
  });
  const earlier = f.memory.learn(
    owner,
    first.conversationId,
    first.position,
    AbortSignal.timeout(5000),
  );
  await assert.rejects(
    f.memory.learn(
      owner,
      second.conversationId,
      second.position,
      AbortSignal.abort(),
    ),
  );
  release();
  await earlier;
});
