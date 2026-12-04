import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { Hono } from "hono";
import { learningTools, learningBaseUrl, LEARNING_TOKEN_HEADER } from "../src/modules/tutoring/learning-tools";
import { tutoringRoutes } from "../src/modules/tutoring/tutoring.routes";
import { createTutoringService } from "../src/modules/tutoring/tutoring.service";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { tutorPrompt } from "../src/modules/tutoring/tutor.prompt";

const id = "22222222-2222-4222-8222-222222222222";
const token = "a".repeat(64);
const source = { id, subject: 2, subjectName: "数学", createdAt: "2026-11-03T00:00:00Z", imageCount: 1, reference: `mistake:${id}` };
const listing = { today: "2026-11-03", timezone: "Asia/Shanghai", fromDate: "2026-10-28", toDate: "2026-11-03", items: [source], nextPage: null };
const detail = { source, analysis: "Existing analysis", questionText: null, images: [{ index: 0, boundingBox: null }], note: "Read source image" };
const image = { source, index: 0, boundingBox: null, mediaType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==" };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
async function execute(tools: ReturnType<typeof learningTools>, name: string, input: unknown, signal?: AbortSignal) {
  return tools[name]!.execute!(input as never, { toolCallId: "fixture", messages: [], abortSignal: signal, context: undefined });
}

test("learning tools use only the configured origin and opaque capability, and strip private response fields", async () => {
  const calls: { url: URL; init?: RequestInit }[] = [];
  const tools = learningTools("https://portal.fixture.test/api/ai-tutor/learning", token, async (input, init) => {
    calls.push({ url: new URL(String(input)), init });
    return reply({ ...listing, studentId: "PRIVATE", credential: "PRIVATE" });
  });
  const result = await execute(tools, "find_mistakes", { subject: 2, fromDate: "2026-10-28", page: 2 });
  assert.equal(calls[0].url.href, "https://portal.fixture.test/api/ai-tutor/learning/mistakes?subject=2&fromDate=2026-10-28&page=2");
  assert.deepEqual(calls[0].init?.headers, { [LEARNING_TOKEN_HEADER]: token, Accept: "application/json" });
  assert.equal(calls[0].init?.redirect, "error");
  assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
  assert.equal(JSON.stringify(tools).includes(token), false);
});

test("unavailable, revoked, malformed and oversized reads never become empty success or leak callback details", async () => {
  for (const response of [reply({ secret: token }, 403), reply({ ...listing, items: null }), new Response("secret=" + token),
    reply({ ...listing, note: "x".repeat(2_100_000) })]) {
    const tools = learningTools("http://portal.fixture.test/learning/", token, async () => response);
    await assert.rejects(execute(tools, "find_mistakes", {}), (error: Error) => !error.message.includes(token) && !error.message.includes("portal.fixture") && /not evidence/.test(error.message));
  }
});

test("mistake detail keeps supported fields from older portals and strips retired conversation evidence", async () => {
  const retained = { ...detail, source: { ...source, reviewState: "automatic" }, questionText: "What is 2 + 2?" };
  const legacy = { ...retained, studentAttempt: { position: 0, quote: "3" }, evidence: "old transcript", storedAnalysis: { version: 1, content: "old analysis" } };
  const tools = learningTools("http://fixture.test/", token, async () => reply(legacy));
  assert.deepEqual(await execute(tools, "read_mistake", { id }), retained);
});

test("an original with rotated EXIF carries its question box into upright model coordinates", async () => {
  const rotated={...image,mediaType:"image/jpeg",data:"/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAUACgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigAooooAKKKKACiiigAooooAKKKKAP//Z",boundingBox:{x1:2,y1:3,x2:20,y2:12}};
  const tools=learningTools("http://fixture.test/",token,async()=>reply(rotated));
  const value=await execute(tools,"read_mistake_image",{id,index:0}) as typeof rotated & {originalWidth:number,originalHeight:number};
  assert.deepEqual([value.originalWidth,value.originalHeight],[20,40]);
  assert.deepEqual(value.boundingBox,{x1:8,y1:2,x2:17,y2:20});
});

test("pagination and actual empty windows remain distinguishable", async () => {
  const tools = learningTools("http://fixture.test/", token, async () => reply({ ...listing, items: [], nextPage: 2 }));
  assert.deepEqual(await execute(tools, "find_mistakes", {}), { ...listing, items: [], nextPage: 2 });
});

test("image results become multimodal tool content and enforce per-turn reading budgets", async () => {
  let reads = 0;
  const tools = learningTools("http://fixture.test/", token, async () => { reads++; return reply(image); });
  const output = await execute(tools, "read_mistake_image", { id, index: 0 });
  const modelOutput = await tools.read_mistake_image!.toModelOutput!({ toolCallId: "image", input: { id, index: 0 }, output });
  assert.equal(modelOutput.type, "content");
  assert.ok(JSON.stringify(modelOutput).includes(image.data));
  assert.ok(JSON.stringify(modelOutput).includes('"type":"file"'));
  await execute(tools, "read_mistake_image", { id, index: 0 });
  await assert.rejects(execute(tools, "read_mistake_image", { id, index: 0 }), /Two source images/);
  assert.equal(reads, 2);
  const limited = learningTools("http://fixture.test/", token, async () => reply(listing));
  for (let i = 0; i < 12; i++) await execute(limited, "find_mistakes", {});
  await assert.rejects(execute(limited, "find_mistakes", {}), /budget reached/);
});

test("cancelled reads settle without a callback retry; mismatched records are rejected", async () => {
  const cancelled = new AbortController(); cancelled.abort(); let calls = 0;
  const tools = learningTools("http://fixture.test/", token, async (_url, init) => {
    calls++; init?.signal?.throwIfAborted(); return reply(detail);
  });
  await assert.rejects(execute(tools, "read_mistake", { id }, cancelled.signal), { name: "AbortError" });
  assert.equal(calls, 1);
  await assert.rejects(execute(tools, "read_mistake", { id: "33333333-3333-4333-8333-333333333333" }), /does not match/);
});

test("learning configuration rejects credentials, redirects in URLs and non-HTTP schemes", () => {
  for (const value of ["file:///etc/passwd", "https://user:secret@fixture.test", "https://fixture.test/?token=x", "https://fixture.test/#x"])
    assert.throws(() => learningBaseUrl(value));
  assert.equal(learningBaseUrl("http://fixture.test/learning"), "http://fixture.test/learning/");
});

const usage = { inputTokens: { total: 8, noCache: 8, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 4, text: 4, reasoning: 0 } };
const finish = (unified: "stop" | "tool-calls"): LanguageModelV4StreamPart => ({ type: "finish", finishReason: { unified, raw: unified }, usage });

test("real Agent route performs list-detail-image tool loop, streams and persists the sourced answer without capability or tool images", async () => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    assert.equal(request.headers[LEARNING_TOKEN_HEADER.toLowerCase()], token);
    assert.equal(request.headers.authorization, undefined);
    seen.push(request.url!);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(request.url!.includes("images/") ? image : request.url!.includes(id) ? detail : listing));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const db = new DatabaseSync(":memory:");
  try {
    let step = 0;
    const answer = `请先尝试这道题。[查看错题来源](mistake:${id})`;
    const provider = new MockLanguageModelV4({ doStream: async () => {
      const current = step++;
      const calls = [
        { toolName: "find_mistakes", input: JSON.stringify({ subject: 2, page: 1 }) },
        { toolName: "read_mistake", input: JSON.stringify({ id }) },
        { toolName: "read_mistake_image", input: JSON.stringify({ id, index: 0 }) },
      ];
      const parts: LanguageModelV4StreamPart[] = current < 3
        ? [{ type: "tool-call", toolCallId: `call-${current}`, ...calls[current] }, finish("tool-calls")]
        : [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: answer }, { type: "text-end", id: "t" }, finish("stop")];
      return { stream: new ReadableStream({ start(controller) { parts.forEach(part => controller.enqueue(part)); controller.close(); } }) };
    } });
    const repository = new ConversationRepository(db);
    const app = new Hono().route("/api/v1/tutoring", tutoringRoutes(createTutoringService({ model: provider }), { conversations: repository, learningUrl: `http://127.0.0.1:${address.port}/` }));
    const response = await app.request("/api/v1/tutoring/chat", { method: "POST", headers: {
      "Content-Type": "application/json", Accept: "text/event-stream", "X-Agent-Owner": "student-fixture", [LEARNING_TOKEN_HEADER]: token,
    }, body: JSON.stringify({ messages: [{ role: "user", content: "复习最近一周数学错题" }] }) });
    const body = await response.text();
    assert.equal(response.status, 200, body); assert.ok(body.includes("event: done"), body); assert.ok(body.includes("mistake:" + id));
    assert.equal(step, 4); assert.equal(seen.length, 3);
    assert.ok(JSON.stringify(provider.doStreamCalls[3].prompt).includes(image.data));
    assert.ok(provider.doStreamCalls.every(call => !JSON.stringify(call).includes(token)));
    const stored = repository.detail("student-fixture", response.headers.get("X-Conversation-Id")!);
    assert.equal(stored.messages.at(-1)?.content, answer);
    assert.equal(JSON.stringify(stored).includes(token), false);
    assert.equal(JSON.stringify(stored).includes(image.data), false);
    assert.ok(tutorPrompt(undefined, [], true).includes("邀请学生尝试"));
    assert.ok(tutorPrompt().includes("没有学习记录读取工具"));
    // Mistake submission was retired with the Student upload workflow: only reads are offered.
    assert.deepEqual(provider.doStreamCalls[0].tools?.map(tool => tool.name).sort(), ["find_mistakes", "read_mistake", "read_mistake_image"]);
    for (const learning of [false, true]) {
      assert.ok(tutorPrompt(undefined, [], learning).includes("不支持保存错题"));
      assert.equal(tutorPrompt(undefined, [], learning).includes("save_mistake"), false);
    }
  } finally { db.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
