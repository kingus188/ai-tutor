import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ApiError, createClient, createConversation, EXAMPLE_MESSAGES, readReply, runExample } from "./tutoring-client.mjs";

const ID = "11111111-1111-4111-8111-111111111111";
const reply = (text, id = ID) => new Response(text, {
  headers: { "content-type": "text/plain; charset=utf-8", "X-Conversation-Id": id },
});
const credentials = () => ({ username: "synthetic-student", password: randomUUID() });

test("client logs in with cookies at root/nested prefixes and sends only each new user message", async () => {
  for (const prefix of ["", "/tutor", "/nested/tutor/"]) {
    const calls = [];
    const input = credentials();
    const session = randomUUID();
    const client = createClient(`http://example.test${prefix}`, { fetchImpl: async (url, options) => {
      const headers = new Headers(options.headers);
      const body = options.body === undefined ? undefined : JSON.parse(options.body);
      calls.push({ path: url.pathname, body, method: options.method });
      assert.equal(options.credentials, "same-origin");
      if (options.method === "POST") {
        assert.equal(headers.get("content-type"), "application/json");
        assert.equal(headers.get("X-Requested-With"), "ai-tutor");
      }
      if (url.pathname.endsWith("/auth/login")) {
        assert.deepEqual(body, input);
        assert.equal(headers.get("cookie"), null);
        return Response.json({ user: { username: input.username } }, {
          headers: { "Set-Cookie": `ai_tutor_session=${session}; HttpOnly; SameSite=Strict; Path=/` },
        });
      }
      assert.equal(headers.get("cookie"), `ai_tutor_session=${session}`);
      if (options.method === "GET") return Response.json(url.pathname.endsWith(ID) ? { id: ID } : [{ id: ID }]);
      return reply(`回复${calls.length}😀`);
    } });
    await client.login(input);
    const conversation = createConversation(client);
    assert.equal(conversation.id, undefined);
    for (const content of EXAMPLE_MESSAGES) await conversation.send(content);
    const chats = calls.slice(1);
    for (let i = 0; i < chats.length; i++) {
      assert.equal(chats[i].path, `${prefix.replace(/\/$/, "")}/api/v1/tutoring/chat`);
      assert.deepEqual(chats[i].body, {
        ...(i ? { conversationId: ID } : {}), messages: [{ role: "user", content: EXAMPLE_MESSAGES[i] }],
      });
    }
    assert.equal(conversation.id, ID);
    assert.equal(conversation.messages.length, EXAMPLE_MESSAGES.length * 2);
    const snapshot = conversation.messages;
    snapshot[0].content = "mutated";
    assert.equal(conversation.messages[0].content, EXAMPLE_MESSAGES[0]);
    assert.deepEqual(await client.listConversations(), [{ id: ID }]);
    assert.deepEqual(await client.getConversation(ID), { id: ID });
    assert.ok(calls.slice(-2).every((call) => call.method === "GET" && call.body === undefined));
  }
});

test("cookie state is private to a client and updates after a new login", async () => {
  const sessions = [randomUUID(), randomUUID()];
  const observed = [];
  let login = 0;
  const fetchImpl = async (url, options) => {
    observed.push(new Headers(options.headers).get("cookie"));
    if (url.pathname.endsWith("/auth/login")) return Response.json({}, {
      headers: { "Set-Cookie": `ai_tutor_session=${sessions[login++]}; HttpOnly; Path=/` },
    });
    return reply("done");
  };
  const a = createClient("http://example.test", { fetchImpl });
  const b = createClient("http://example.test", { fetchImpl });
  await a.login(credentials());
  await a.chat({ messages: [{ role: "user", content: "first" }] });
  await b.chat({ messages: [{ role: "user", content: "anonymous" }] });
  await a.login(credentials());
  await a.chat({ messages: [{ role: "user", content: "second" }] });
  assert.deepEqual(observed, [null, `ai_tutor_session=${sessions[0]}`, null,
    `ai_tutor_session=${sessions[0]}`, `ai_tutor_session=${sessions[1]}`]);
});

test("UTF-8 survives every byte boundary and flushes buffered bytes at EOF", async () => {
  const text = "你😀好 café";
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const pieces = [];
  assert.equal(await readReply(new Response(body, { headers: { "content-type": "text/plain" } }), (piece) => pieces.push(piece)), text);
  assert.equal(pieces.join(""), text);
  assert.ok(!pieces.some((piece) => piece.includes("�")));
  assert.equal(body.locked, false);
  // An incomplete final code point uses TextDecoder's replacement behavior.
  assert.equal(await readReply(new Response(Uint8Array.of(0xe4), { headers: { "content-type": "text/plain" } })), "�");
});

test("JSON/gateway failures remain structured; unexpected success framing is rejected", async () => {
  const client = createClient("http://example.test/tutor", { fetchImpl: async () =>
    new Response(JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "Login required" } }), { status: 401 }) });
  await assert.rejects(client.chat({}), (error) => error instanceof ApiError && error.status === 401 && error.code === "UNAUTHENTICATED");
  await assert.rejects(client.login(credentials()), (error) => error instanceof ApiError && error.status === 401);
  await assert.rejects(readReply(new Response("gateway", { status: 504 })), (error) => error.code === "HTTP_ERROR" && error.status === 504);
  await assert.rejects(readReply(new Response("data: text", { headers: { "content-type": "text/event-stream" } })), /Expected text\/plain/);
});

test("callback failure cancels/releases reader and failed/cancelled turns can be retried", async () => {
  let cancelled = 0;
  const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("partial")); }, cancel() { cancelled++; } });
  await assert.rejects(readReply(new Response(body, { headers: { "content-type": "text/plain" } }), () => { throw new Error("stop"); }), /stop/);
  assert.equal(cancelled, 1);
  assert.equal(body.locked, false);
  const abort = new AbortController();
  let calls = 0;
  const conversation = createConversation({ chat: async (_request, { signal, onConversation }) => {
    calls++;
    signal?.throwIfAborted();
    onConversation(ID);
    return "complete";
  } });
  abort.abort();
  await assert.rejects(conversation.send("retry", { signal: abort.signal }), { name: "AbortError" });
  assert.deepEqual(conversation.messages, []);
  assert.equal(conversation.id, undefined);
  await conversation.send("retry");
  assert.equal(calls, 2);
  assert.equal(conversation.id, ID);
  assert.deepEqual(conversation.messages, [{ role: "user", content: "retry" }, { role: "assistant", content: "complete" }]);
});

test("a failed streamed turn keeps its server ID for retry without committing local history", async () => {
  const requests = [];
  const client = createClient("http://example.test", { fetchImpl: async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return reply("complete");
  } });
  const conversation = createConversation(client);
  await assert.rejects(conversation.send("retry", { onText: () => { throw new Error("stop"); } }), /stop/);
  assert.deepEqual(conversation.messages, []);
  assert.equal(conversation.id, ID);
  await conversation.send("retry");
  assert.deepEqual(requests, [
    { messages: [{ role: "user", content: "retry" }] },
    { conversationId: ID, messages: [{ role: "user", content: "retry" }] },
  ]);
  assert.equal(conversation.messages.length, 2);
});

test("one conversation cannot race its history or silently drop old turns", async () => {
  let release;
  const conversation = createConversation({ chat: (_request, { onConversation }) => {
    onConversation(ID);
    return new Promise((resolve) => { release = resolve; });
  } });
  const pending = conversation.send("first");
  await assert.rejects(conversation.send("racing"), /current reply/);
  release("done");
  await pending;
  const full = createConversation({ chat: async (_request, { onConversation }) => { onConversation(ID); return "done"; } });
  for (let i = 0; i < 40; i++) await full.send(`${i}`);
  await assert.rejects(full.send("overflow"), /History is full/);
  assert.equal(full.messages.length, 80);
});

test("example logs in then submits the original question/image without a recognition/solve preflight", async (t) => {
  const calls = [];
  const session = randomUUID();
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ path: url.pathname, body: JSON.parse(options.body) });
    if (url.pathname.endsWith("/auth/login")) return Response.json({}, {
      headers: { "Set-Cookie": `ai_tutor_session=${session}; HttpOnly; Path=/` },
    });
    assert.equal(new Headers(options.headers).get("cookie"), `ai_tutor_session=${session}`);
    return reply("答案：x=2。两边减去1。");
  });
  for (const input of [{ text: "x+1=3" }, { image: "data:image/png;base64,QUJD" }]) {
    calls.length = 0;
    const history = await runExample({ baseUrl: "http://example.test/tutor", input, credentials: credentials() });
    assert.equal(history.length, 8);
    assert.equal(calls.length, 5);
    assert.equal(calls[0].path, "/tutor/api/v1/auth/login");
    const chats = calls.slice(1);
    assert.ok(chats.every((call) => call.path === "/tutor/api/v1/tutoring/chat"));
    assert.deepEqual(Object.keys(chats[0].body), ["messages"]);
    assert.equal(chats[0].body.messages[0].content, "text" in input ? input.text : "请解答图片中的题目。");
    if ("image" in input) assert.equal(chats[0].body.messages[0].image, input.image);
    for (const call of chats.slice(1)) {
      assert.equal(call.body.conversationId, ID);
      assert.equal(call.body.messages.length, 1);
      assert.equal(call.body.messages[0].image, undefined);
    }
  }
});
