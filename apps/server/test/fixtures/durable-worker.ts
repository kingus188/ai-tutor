import { createApp } from "../../src/app";
import { createAuthService } from "../../src/modules/auth/auth.service";
import { MockLanguageModelV4 } from "ai/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { TutoringStorage } from "../../src/modules/tutoring/durable-storage";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";

const phase = process.argv[2];
const dbPath = process.env.DURABLE_TEST_DB;
const secret = process.env.DURABLE_TEST_SECRET;
const password = process.env.DURABLE_TEST_PASSWORD;
if (!dbPath || !secret || !password) throw new Error("Missing durable worker test configuration");
const JSON_HEADERS = { "Content-Type": "application/json", "X-Requested-With": "ai-tutor" };
const IMAGE = "data:image/png;base64,iVBORw0KGgo=";
const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({
  start(controller) {
    controller.enqueue({ type: "text-start", id: "t" });
    controller.enqueue({ type: "text-delta", id: "t", delta: phase === "crash" ? "未完成" : `answer:${phase}` });
    if (phase === "crash") return;
    controller.enqueue({ type: "text-end", id: "t" });
    controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: USAGE });
    controller.close();
  },
}) }) });
const auth = createAuthService({ databasePath: dbPath, jwtSecret: secret, adminUsername: "durable-test", adminPassword: password });
const app = createApp({ model, auth });
const login = await app.request("/api/v1/auth/login", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ username: "durable-test", password }) });
if (login.status !== 200) throw new Error(`Worker login failed: ${login.status}`);
const cookie = login.headers.get("set-cookie")?.split(";")[0];
if (!cookie) throw new Error("Missing test worker session");
const headers = { ...JSON_HEADERS, Cookie: cookie };
let id = process.env.DURABLE_TEST_CONVERSATION;
let before: unknown;
if (id) {
  const response = await app.request(`/api/v1/tutoring/conversations/${id}`, { headers });
  if (response.status !== 200) throw new Error(`Restored detail failed: ${response.status}`);
  before = await response.json();
}
const message = phase === "seed" ? { role: "user", content: "原题", image: IMAGE } : { role: "user", content: phase === "continue" ? "继续追问" : "中断的追问" };
const response = await app.request("/api/v1/tutoring/chat", { method: "POST", headers, body: JSON.stringify({ ...(id ? { conversationId: id } : {}), messages: [message] }) });
if (response.status !== 200) throw new Error(`Worker chat failed: ${response.status} ${await response.text()}`);
id = response.headers.get("X-Conversation-Id") ?? undefined;
if (!id) throw new Error("Missing worker conversation ID");
if (phase === "crash") {
  const reader = response.body!.getReader();
  const first = await reader.read();
  process.send?.({ phase, id, text: new TextDecoder().decode(first.value) });
  // The parent kills this process after durable admission and partial output.
  await new Promise(() => {});
} else {
  const text = await response.text();
  const after = await (await app.request(`/api/v1/tutoring/conversations/${id}`, { headers })).json();
  const storage = new TutoringStorage(auth.database, id);
  const receipts = await storage.scanSubmissions({ conversationId: ROOT_CONVERSATION_ID, order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
  const entries = await storage.scanEntries({ conversationId: ROOT_CONVERSATION_ID, order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
  process.send?.({ phase, id, text, before, after, prompt: model.doStreamCalls[0]?.prompt, inputs: receipts.items.filter((record) => record.type === "input").length, pending: receipts.items.filter((record) => record.status === "queued" || record.status === "placed").length, interruptedInputs: entries.items.filter((entry) => entry.kind === "pi.user" && JSON.stringify(entry.model).includes("中断的追问")).length });
  await storage.close(BACKGROUND_CONTEXT);
  auth.close();
  process.disconnect?.();
}
