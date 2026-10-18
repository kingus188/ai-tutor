// Node 22/24, no additional dependencies. See docs/api.md for the HTTP contract.
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { pathToFileURL } from "node:url";

// Keep this identical to packages/shared/src/constants.ts TUTOR_COMMANDS.fullSolution.
export const FULL_SOLUTION = "【查看完整解答】";
export const EXAMPLE_MESSAGES = [
  "我准备好了，请开始引导我做这道题。",
  "我想先整理等号两边。",
  "我有点卡住了，给我一点提示。",
  FULL_SOLUTION,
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
  async function post(path, body, signal) {
    return fetchImpl(new URL(`api/v1/${path}`, base), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), signal,
    });
  }
  async function json(path, body, signal) {
    return (await checkResponse(await post(path, body, signal), "application/json")).json();
  }
  return {
    recognize: (input, { signal } = {}) => json("problems/recognize", input, signal),
    solve: (problem, { signal } = {}) => json("problems/solve", problem, signal),
    chat: async (request, { signal, onText } = {}) =>
      readReply(await post("tutoring/chat", request, signal), onText),
  };
}

export function createConversation(client, token) {
  const history = [];
  let busy = false;
  return {
    get messages() { return history.map((message) => ({ ...message })); },
    async send(content, { image, signal, onText } = {}) {
      if (busy) throw new Error("Wait for this conversation's current reply");
      const user = image === undefined ? { role: "user", content } : { role: "user", content, image };
      // Never silently truncate history to fit the API limit.
      if (history.length + 1 > 80) throw new Error("History is full; start a new problem");
      busy = true;
      try {
        const reply = await client.chat({ token, messages: [...history, user] }, { signal, onText });
        history.push(user, { role: "assistant", content: reply });
        return reply;
      } finally { busy = false; }
      // Failed/cancelled turns are not committed; the caller can retry explicitly.
    },
  };
}

export async function runExample({ baseUrl, input, signal, onText = () => {}, onProblem = () => {} }) {
  const client = createClient(baseUrl);
  const problem = await client.recognize(input, { signal });
  onProblem(problem);
  const { token } = await client.solve({ ...problem, ...("image" in input ? { image: input.image } : {}) }, { signal });
  // The returned token is only passed back unchanged; it is never decoded or printed.
  const conversation = createConversation(client, token);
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
    await runExample({ baseUrl, input, signal: abort.signal,
      onProblem: ({ subject, question }) => console.log(`${subject}: ${question}`),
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
