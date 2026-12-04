import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { createApp } from "../src/app";
import { MemoryObjectStore } from "../src/infra/storage/object-store";
import { ConversationRepository } from "../src/modules/tutoring/conversation.repository";
import { blobKey, restoreImages, SharedOriginals } from "../src/modules/tutoring/shared-originals";
import { encodeJournal } from "../src/modules/tutoring/durable-storage";
import { testRepository } from "./support/database";

const PATH = "/api/v1/tutoring";
const DATA = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR42mNsYGBgYmBgAAADmACE7mkcXwAAAABJRU5ErkJggg==";
const IMAGE = `data:image/png;base64,${DATA}`;
const SHA = createHash("sha256").update(Buffer.from(DATA, "base64")).digest("hex");
const REF = `blob:image/png:${SHA}`;
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const finish = { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage } as const;

async function fixture(t: TestContext, store = new MemoryObjectStore()) {
  const { db, conversations } = await testRepository(t, { images: store });
  const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({ start(c) {
    c.enqueue({ type: "text-start", id: "a" }); c.enqueue({ type: "text-delta", id: "a", delta: "答案" }); c.enqueue({ type: "text-end", id: "a" }); c.enqueue(finish); c.close();
  } }) }) });
  const appFor = (repository: ConversationRepository) => createApp({ model, conversations: repository, streamEventFlushMs: 0 });
  let app = appFor(conversations);
  const headers = (owner: string) => ({ "Content-Type": "application/json", "X-Agent-Owner": owner, Accept: "text/event-stream" });
  return {
    db, store, model, conversations,
    reopen: async () => { app = appFor(await new ConversationRepository(db, store).init()); },
    chat: (body: unknown, owner = "owner-a") => app.request(`${PATH}/chat`, { method: "POST", headers: headers(owner), body: JSON.stringify(body) }),
    detail: (id: string, owner = "owner-a") => app.request(`${PATH}/conversations/${id}`, { headers: headers(owner) }),
  };
}

/** Every text value in every table: no image bytes may be persisted inline. */
async function persistedText(db: Awaited<ReturnType<typeof testRepository>>["db"]) {
  const columns = await db.query<{ table_name: string; column_name: string }>(
    "SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public' AND data_type IN ('text','character varying','jsonb')",
  );
  let all = "";
  for (const { table_name, column_name } of columns)
    for (const row of await db.query<{ v: string | null }>(`SELECT "${column_name}"::text AS v FROM "${table_name}"`)) all += `${row.v ?? ""}\n`;
  return all;
}

test("student images are stored in the owner's object space by reference and restored for history and follow-ups", async (t) => {
  const f = await fixture(t);
  const first = await f.chat({ messages: [{ role: "user", content: "原题", image: IMAGE }] });
  const id = first.headers.get("X-Conversation-Id")!;
  assert.match(await first.text(), /event: done/);
  // One object, content-addressed under the owner's own key space.
  assert.deepEqual([...f.store.objects.keys()], [blobKey("owner-a", SHA)]);
  assert.deepEqual(Buffer.from(f.store.objects.get(blobKey("owner-a", SHA))!.body).toString("base64"), DATA);
  assert.equal((await f.db.one<{ image: string }>("SELECT image FROM agent_messages WHERE position=0"))!.image, REF);
  const text = await persistedText(f.db);
  assert.doesNotMatch(text, /base64,|iVBORw0KGgo/);
  assert.match(text, /"version":2,"refs":\["blob:image\/png:/);
  // History and a follow-up after reopening read the bytes back.
  await f.reopen();
  assert.equal((await (await f.detail(id)).json()).messages[0].image, IMAGE);
  const next = await f.chat({ conversationId: id, messages: [{ role: "user", content: "继续", image: IMAGE }] });
  assert.match(await next.text(), /event: done/);
  assert.ok(JSON.stringify(f.model.doStreamCalls.at(-1)!.prompt).includes(DATA.replace(/=+$/, "")));
  // The same bytes again reuse one object.
  assert.equal(f.store.objects.size, 1);
  assert.doesNotMatch(await persistedText(f.db), /base64,|iVBORw0KGgo/);
});

test("a reference never resolves in another owner's space, and bytes must match their address", async () => {
  const store = new MemoryObjectStore();
  const signal = new AbortController().signal;
  const forOwner = (owner: string) => new SharedOriginals("c", undefined, undefined, false, signal, { store, owner });
  const a = forOwner("owner-a");
  await a.keep(IMAGE);
  assert.equal(a.stored(IMAGE), REF);
  const fresh = forOwner("owner-a");
  await fresh.read(REF);
  assert.equal(fresh.cached(REF), IMAGE);
  await assert.rejects(forOwner("owner-b").read(REF), { code: "SHARED_ORIGINAL_UNAVAILABLE" });
  store.objects.get(blobKey("owner-a", SHA))!.body[0] ^= 1;
  await assert.rejects(forOwner("owner-a").read(REF), { code: "SHARED_ORIGINAL_UNAVAILABLE" });
  await assert.rejects(forOwner("owner-a").read("blob:image/png:not-a-hash"), { code: "SHARED_ORIGINAL_UNAVAILABLE" });
});

test("an object store failure refuses the turn before any history or model call, and a failed read is a 503", async (t) => {
  const f = await fixture(t);
  t.mock.method(console, "error", () => {});
  f.store.failNextPuts = 1;
  const refused = await f.chat({ messages: [{ role: "user", content: "原题", image: IMAGE }] });
  assert.equal(refused.status, 503);
  assert.equal((await refused.json()).error.code, "IMAGE_STORE_UNAVAILABLE");
  assert.equal(f.model.doStreamCalls.length, 0);
  assert.equal((await f.db.one<{ n: number }>("SELECT count(*)::int AS n FROM agent_messages"))!.n, 0);
  const saved = await f.chat({ messages: [{ role: "user", content: "原题", image: IMAGE }] });
  const id = saved.headers.get("X-Conversation-Id")!;
  await saved.text();
  t.mock.method(f.store, "get", async () => { throw new Error("synthetic read failure"); });
  const detail = await f.detail(id);
  assert.equal(detail.status, 503);
  assert.equal((await detail.json()).error.code, "IMAGE_STORE_UNAVAILABLE");
});

test("journal envelopes stay version 1 for shared originals alone and list every reference in version 2", () => {
  const block = (data: string) => [{ type: "image", mimeType: "image/png", data }];
  const writes = (images: string[]) => images.map((data) => ({ op: "append", value: block(data) })) as never;
  const refs = new Map([["A", "original:4f2b8f6c-7d1e-4a51-9d4e-2b6f0c1a9e33"], ["B", REF]]);
  const stored = { stored: (image: string) => refs.get(image.slice(image.indexOf(",") + 1)) ?? image };
  assert.match(encodeJournal(writes(["A"]), stored), /^\{"version":1,"originalIds":\["4f2b8f6c-7d1e-4a51-9d4e-2b6f0c1a9e33"\]/);
  assert.match(encodeJournal(writes(["A", "B"]), stored), new RegExp(`^\\{"version":2,"refs":\\["original:4f2b8f6c-7d1e-4a51-9d4e-2b6f0c1a9e33","${REF}"\\]`));
  assert.equal(encodeJournal(writes(["C"]), stored), JSON.stringify(writes(["C"])));
});

test("a stopped turn with an image resumes with the same bytes, and clearing hides history without deleting objects", async (t) => {
  const store = new MemoryObjectStore();
  const { db, conversations } = await testRepository(t, { images: store });
  let hold = true;
  const model = new MockLanguageModelV4({ doStream: async ({ abortSignal }) => ({ stream: new ReadableStream({ start(c) {
    c.enqueue({ type: "text-start", id: "a" }); c.enqueue({ type: "text-delta", id: "a", delta: "部分" });
    if (hold) { abortSignal?.addEventListener("abort", () => c.error(abortSignal.reason)); return; }
    c.enqueue({ type: "text-end", id: "a" }); c.enqueue(finish); c.close();
  } }) }) });
  const app = createApp({ model, conversations, streamEventFlushMs: 0 });
  const headers = { "Content-Type": "application/json", "X-Agent-Owner": "owner-a", Accept: "text/event-stream" };
  const started = await app.request(`${PATH}/chat`, { method: "POST", headers, body: JSON.stringify({ messages: [{ role: "user", content: "原题", image: IMAGE }] }) });
  const executionId = started.headers.get("X-Execution-Id")!;
  const id = started.headers.get("X-Conversation-Id")!;
  const reader = started.body!.getReader();
  await reader.read();
  const stopped = await app.request(`${PATH}/executions/${executionId}/stop`, { method: "POST", headers, body: "{}" });
  assert.equal((await stopped.json()).status, "cancelled");
  await reader.cancel().catch(() => {});
  hold = false;
  // The stopped turn releases its lock as its stream winds down; clients retry a 409.
  let resumed!: Response;
  for (let attempt = 0; attempt < 50; attempt++) {
    resumed = await app.request(`${PATH}/executions/${executionId}/resume`, { method: "POST", headers, body: "{}" });
    if (resumed.status !== 409) break;
    await resumed.text();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.match(await resumed.text(), /event: done/);
  assert.ok(JSON.stringify(model.doStreamCalls.at(-1)!.prompt).includes(DATA.replace(/=+$/, "")));
  const detail = await app.request(`${PATH}/conversations/${id}`, { headers });
  assert.equal((await detail.json()).messages[0].image, IMAGE);
  assert.doesNotMatch(await persistedText(db), /base64,|iVBORw0KGgo/);
  // Clearing hides the conversation; the object stays for any other holder.
  assert.equal((await app.request(`${PATH}/conversations`, { method: "DELETE", headers })).status, 200);
  assert.equal((await app.request(`${PATH}/conversations/${id}`, { headers })).status, 404);
  assert.ok(store.objects.has(blobKey("owner-a", SHA)));
});

test("a non-canonical new upload is refused, while earlier non-canonical history still continues", async (t) => {
  const f = await fixture(t);
  // "h" carries nonzero padding bits: it decodes to the same bytes as the canonical "g".
  const refused = await f.chat({ messages: [{ role: "user", content: "原题", image: `data:image/png;base64,${DATA.slice(0, -3)}h==` }] });
  assert.equal(refused.status, 400);
  assert.equal((await refused.json()).error.code, "INVALID_IMAGE");
  assert.equal(f.model.doStreamCalls.length, 0);
  assert.equal(f.store.objects.size, 0);
  // History written inline before the rule (no object store then) still continues.
  const legacy = `data:image/png;base64,${DATA.slice(0, -3)}h==`;
  await f.db.run("INSERT INTO agent_conversations(id,owner_id,title,created_at,updated_at,revision) VALUES('11111111-1111-4111-8111-111111111111','owner-a','t',1,2,1)");
  await f.db.run("INSERT INTO agent_messages(conversation_id,position,role,content,image) VALUES('11111111-1111-4111-8111-111111111111',0,'user','旧图',$1),('11111111-1111-4111-8111-111111111111',1,'assistant','答',NULL)", [legacy]);
  const next = await f.chat({ conversationId: "11111111-1111-4111-8111-111111111111", messages: [{ role: "user", content: "继续" }] });
  assert.match(await next.text(), /event: done/);
});

test("an aborted operation stops object store requests and their retries", async () => {
  const controller = new AbortController();
  const store = new MemoryObjectStore();
  const originals = new SharedOriginals("c", undefined, undefined, false, controller.signal, { store, owner: "owner-a" });
  controller.abort();
  await assert.rejects(originals.keep(IMAGE), { name: "AbortError" });
  assert.equal(store.objects.size, 0);
});

test("history images are read concurrently, and a tool image with an uppercase media type is stored", async () => {
  const store = new MemoryObjectStore();
  let inFlight = 0, peak = 0;
  const get = store.get.bind(store);
  store.get = async (...args) => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 5)); inFlight--; return get(...args); };
  const signal = new AbortController().signal;
  const writer = new SharedOriginals("c", undefined, undefined, false, signal, { store, owner: "owner-a" });
  const images = Array.from({ length: 6 }, (_, i) => `data:image/PNG;base64,${Buffer.from(`image-${i}`).toString("base64")}`);
  for (const image of images) await writer.keep(image);
  const refs = images.map((image) => writer.stored(image));
  assert.ok(refs.every((ref) => /^blob:image\/png:/.test(ref)));
  const reader = new SharedOriginals("c", undefined, undefined, false, signal, { store, owner: "owner-a" });
  const restored = await restoreImages(refs.map((image) => ({ image })), reader);
  assert.equal(restored.length, 6);
  assert.ok(peak > 1 && peak <= 4, String(peak));
});
