// Node 22/24, no additional dependencies. See docs/api.md for the HTTP contract.
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { pathToFileURL } from "node:url";

export const EXAMPLE_MESSAGES = [
  "能解释一下解答中用到的关键原理吗？",
  "这道题用到了哪些知识点？",
  "还有其他解法吗？",
];

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function checkResponse(response, expectedType) {
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(response.status, body?.error?.code ?? "HTTP_ERROR",
      body?.error?.message ?? `HTTP ${response.status} (possibly a gateway error)`);
  }
  if (!response.headers.get("content-type")?.toLowerCase().startsWith(expectedType)) {
    await response.body?.cancel();
    throw new Error(`Expected ${expectedType} response`);
  }
  return response;
}

// Neither a network chunk nor a decoded piece is a message/model boundary.
export async function readReply(response, onText = () => {}) {
  await checkResponse(response, "text/plain");
  if (!response.body) throw new Error("Missing response body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let text = "";
  let completed = false;
  async function append(piece) {
    if (!piece) return;
    text += piece;
    await onText(piece);
  }
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await append(decoder.decode(value, { stream: true }));
    }
    await append(decoder.decode()); // Flush buffered bytes at EOF.
    completed = true;
    return text;
  } finally {
    // Includes callback errors and transport/cancellation errors.
    try { if (!completed) await reader.cancel(); } catch {}
    reader.releaseLock();
  }
}

export function createClient(baseUrl, { fetchImpl = globalThis.fetch } = {}) {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.search || base.hash) {
    throw new Error("Use an HTTP(S) base URL with an optional path prefix, without query or fragment");
  }
  base.pathname = base.pathname.replace(/\/+$/, "") + "/";
  // Node fetch has no cookie jar; browsers manage HttpOnly cookies themselves.
  const cookies = new Map();
  async function request(path, { body, signal } = {}) {
    const headers = { ...(body === undefined ? {} : {
      "Content-Type": "application/json", "X-Requested-With": "ai-tutor",
    }), ...(cookies.size ? { Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; ") } : {}) };
    const response = await fetchImpl(new URL(`api/v1/${path}`, base), {
      method: body === undefined ? "GET" : "POST", headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal, credentials: "same-origin",
    });
    for (const cookie of response.headers.getSetCookie?.() ?? []) {
      const pair = cookie.split(";", 1)[0];
      const separator = pair.indexOf("=");
      if (separator < 1) continue;
      const name = pair.slice(0, separator), value = pair.slice(separator + 1);
      if (value) cookies.set(name, value); else cookies.delete(name);
    }
    return response;
  }
  async function json(path, body, signal) {
    return (await checkResponse(await request(path, { body, signal }), "application/json")).json();
  }
  return {
    login: (credentials, { signal } = {}) => json("auth/login", credentials, signal),
    recognize: (input, { signal } = {}) => json("problems/recognize", input, signal),
    solve: (problem, { signal } = {}) => json("problems/solve", problem, signal),
    listConversations: ({ signal } = {}) => json("tutoring/conversations", undefined, signal),
    getConversation: (id, { signal } = {}) => json(`tutoring/conversations/${encodeURIComponent(id)}`, undefined, signal),
    chat: async (body, { signal, onText, onConversation } = {}) => {
      const response = await checkResponse(await request("tutoring/chat", { body, signal }), "text/plain");
      const id = response.headers.get("X-Conversation-Id");
      try { if (id) await onConversation?.(id); }
      catch (error) { await response.body?.cancel(); throw error; }
      return readReply(response, onText);
    },
  };
}

export function createConversation(client) {
  const history = [];
  let id;
  let busy = false;
  return {
    get id() { return id; },
    get messages() { return history.map((message) => ({ ...message })); },
    async send(content, { image, signal, onText } = {}) {
      if (busy) throw new Error("Wait for this conversation's current reply");
      const user = image === undefined ? { role: "user", content } : { role: "user", content, image };
      // Never silently truncate history to fit the API limit.
      if (history.length + 1 > 80) throw new Error("History is full; start a new problem");
      busy = true;
      try {
        const reply = await client.chat({ ...(id ? { conversationId: id } : {}), messages: [user] }, {
          signal, onText, onConversation: (receivedId) => { id = receivedId; },
        });
        history.push(user, { role: "assistant", content: reply });
        return reply;
      } finally { busy = false; }
      // Failed/cancelled turns are not committed; the caller can retry explicitly.
    },
  };
}

export async function runExample({ baseUrl, input, credentials, signal, onText = () => {} }) {
  const client = createClient(baseUrl);
  if (credentials) await client.login(credentials, { signal });
  const conversation = createConversation(client);
  await conversation.send("image" in input ? "请解答图片中的题目。" : input.text, {
    signal, onText, ...("image" in input ? { image: input.image } : {}),
  });
  await onText("\n");
  for (const message of EXAMPLE_MESSAGES) {
    await conversation.send(message, { signal, onText });
    await onText("\n");
  }
  return conversation.messages;
}

async function main() {
  const [baseUrl, mode, value, ...extra] = process.argv.slice(2);
  if (!baseUrl || extra.length || (mode !== undefined && !["--text", "--image"].includes(mode)) || (mode && !value)) {
    throw new Error("Usage: node examples/tutoring-client.mjs BASE_URL [--text QUESTION | --image FILE]");
  }
  const credentials = { username: process.env.AUTH_USERNAME, password: process.env.AUTH_PASSWORD };
  if (!credentials.username || !credentials.password) {
    throw new Error("Set AUTH_USERNAME and AUTH_PASSWORD before running this example");
  }
  let input = { text: value ?? "解方程 x + 1 = 3。" };
  if (mode === "--image") {
    const mediaType = { ".jpg": "jpeg", ".jpeg": "jpeg", ".png": "png", ".webp": "webp" }[extname(value).toLowerCase()];
    if (!mediaType) throw new Error("Use a JPEG, PNG or WebP image");
    input = { image: `data:image/${mediaType};base64,${(await readFile(value)).toString("base64")}` };
  }
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.on("SIGINT", cancel);
  try {
    await runExample({ baseUrl, input, credentials, signal: abort.signal,
      onText: (piece) => { process.stdout.write(piece); },
    });
  } catch (error) {
    if (!abort.signal.aborted) throw error;
    console.error("\nCancelled; incomplete turn was not saved.");
    process.exitCode = 130;
  } finally { process.off("SIGINT", cancel); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
