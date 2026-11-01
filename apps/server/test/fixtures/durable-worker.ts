import { createApp } from "../../src/app";
import { openAgentDatabase } from "../../src/infra/db/agent.database";
import { ConversationRepository } from "../../src/modules/tutoring/conversation.repository";
import { MockLanguageModelV4 } from "ai/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { TutoringStorage } from "../../src/modules/tutoring/durable-storage";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";

const phase = process.argv[2];
const dbPath = process.env.DURABLE_TEST_DB;
if (!dbPath) throw new Error("Missing durable worker test database");
const headers = { "Content-Type": "application/json", "X-Agent-Owner": "durable-test-owner" };
const USAGE = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({ start(controller) {
  controller.enqueue({ type: "text-start", id: "t" });
  controller.enqueue({ type: "text-delta", id: "t", delta: phase === "crash" ? "未完成" : `answer:${phase}` });
  if (phase === "crash") return;
  controller.enqueue({ type: "text-end", id: "t" });
  controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: USAGE });
  controller.close();
} }) }) });
const db = openAgentDatabase(dbPath);
const app = createApp({ model, conversations: new ConversationRepository(db) });
let id = process.env.DURABLE_TEST_CONVERSATION;
let before: unknown;
if (id) {
  const response = await app.request(`/api/v1/tutoring/conversations/${id}`, { headers });
  if (response.status !== 200) throw new Error(`Restored detail failed: ${response.status}`);
  before = await response.json();
}
const message = phase === "seed" ? { role: "user", content: "原题", image: "data:image/png;base64,iVBORw0KGgo=" } : { role: "user", content: phase === "continue" ? "继续追问" : "中断的追问" };
const response = await app.request("/api/v1/tutoring/chat", { method: "POST", headers, body: JSON.stringify({ ...(id ? { conversationId: id } : {}), messages: [message] }) });
if (response.status !== 200) throw new Error(`Worker chat failed: ${response.status} ${await response.text()}`);
id = response.headers.get("X-Conversation-Id") ?? undefined;
if (!id) throw new Error("Missing worker conversation ID");
if (phase === "crash") {
  const first = await response.body!.getReader().read();
  process.send?.({ id, text: new TextDecoder().decode(first.value) });
  await new Promise(() => {});
} else {
  const text = await response.text();
  const after = await (await app.request(`/api/v1/tutoring/conversations/${id}`, { headers })).json();
  const storage = new TutoringStorage(db, id);
  const receipts = await storage.scanSubmissions({ conversationId: ROOT_CONVERSATION_ID, order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
  const entries = await storage.scanEntries({ conversationId: ROOT_CONVERSATION_ID, order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
  process.send?.({ id, text, before, after, prompt: model.doStreamCalls[0]?.prompt, inputs: receipts.items.filter((record) => record.type === "input").length, pending: receipts.items.filter((record) => record.status === "queued" || record.status === "placed").length, interruptedInputs: entries.items.filter((entry) => entry.kind === "pi.user" && JSON.stringify(entry.model).includes("中断的追问")).length });
  await storage.close(BACKGROUND_CONTEXT);
  db.close();
  process.disconnect?.();
}
