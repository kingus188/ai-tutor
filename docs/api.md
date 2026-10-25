# Direct-answer API

Submit text or a problem image directly to chat and receive a detailed worked solution as a UTF-8 stream, starting with the first reply. No recognition, structured solve, encrypted solution or special answer command is required first. All operations use `POST` and `Content-Type: application/json`.

Account and administration operations are documented separately in [Accounts and permissions](auth.md#http-api). They use cookie authentication; tutoring endpoints below remain public.


## Migration from v0.1.1 to v0.1.2

Starting with v0.1.2, the encrypted-solution API has been removed. Upgrade the frontend and backend together. Chat now needs only `messages`; resend the actual question, original images and completed conversation history rather than the old `token`. The structured solve response is now `{ answer, steps, points }`. `SOLUTION_SECRET` is no longer required or used. An old encrypted value cannot restore the question in this implementation.

The existing `/api/v1` paths are retained for testing, with these changed request/response contracts. Unknown object keys are stripped, so sending a legacy `token` field does not restore the old behavior.

| Operation | Path | Successful response |
|---|---|---|
| Direct chat | `/api/v1/tutoring/chat` | `200 text/plain; charset=utf-8` |
| Optional recognition | `/api/v1/problems/recognize` | `200` JSON `{ subject, question }` |
| Optional structured solve | `/api/v1/problems/solve` | `200` JSON `{ answer, steps, points }` |

## Direct chat

```bash
curl -N http://127.0.0.1:3000/api/v1/tutoring/chat \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"解方程 x + 1 = 3。"}]}'
```

When one image or message contains several problems, the model is instructed to state how many there are and then answer them in order under `### 第 N 题` headings, finishing each problem (approach, steps and answer) before starting the next. Because the reply streams, problem 1 is visible while later problems are still being generated. A single problem has no numbered heading. This is model guidance: a thinking model may still reason about every problem before it writes the first answer; use [reasoning mode](#reasoning-mode) to show that progress.

The model is instructed to give a detailed solution in its first reply: explain the approach, each step and its formula, reasoning or evidence, include relevant calculations/units, and summarize or check the result where appropriate. A short final answer alone is not the intended response. Students do not need to request a detailed explanation separately or click an extra button. Follow-ups remain available for specific questions or alternative methods. There is no answer-hiding rule, special command or 150-character response limit. This is model guidance; it does not guarantee correct answers.

For image input, use a user message such as:

```json
{
  "messages": [
    {
      "role": "user",
      "content": "请解答图片中的题目。",
      "image": "data:image/png;base64,<encoded image>"
    }
  ]
}
```

For a follow-up, send all completed turns in order, followed by the new user message:

```json
{
  "messages": [
    { "role": "user", "content": "解方程 x + 1 = 3。" },
    { "role": "assistant", "content": "答案：x=2。等式两边减去1即可。" },
    { "role": "user", "content": "为什么两边都可以减1？" }
  ]
}
```

### Chat request limits

| Field | Contract |
|---|---|
| `messages` | Required array of 1–80 entries; history is not silently truncated. |
| `reasoning` | Optional boolean. `true` switches the response to the [reasoning-mode](#reasoning-mode) NDJSON stream; omitted or `false` keeps plain text. |
| `model` | Optional model id from [`GET /api/v1/models`](#choosing-a-model). Omit it to use the default model with automatic fallback. |
| `role` | Only `user` or `assistant`. Client-supplied `system` and `tool` roles are rejected before any model call. |
| User `content` | Required string, up to 2,000 Unicode code points; whitespace is preserved. Empty text is allowed for image messages. |
| Assistant `content` | Required string, up to 20,000 Unicode code points, so complete solutions can be sent back as history. |
| `image` | Optional JPEG/PNG/WebP data URL, up to 6,000,000 characters including its prefix. |

All user images are forwarded with their original history entries so a later question can still refer to the diagram. Assistant images are ignored. An empty-text user image gets a default instruction to solve the pictured problem. All retained images count toward the body limit, including on follow-ups. Keep the total JSON body within 8 MiB; start a new conversation if history exceeds the limits.

### Stream and cancellation

Successful chat is incremental plain UTF-8 text, with `Cache-Control: no-store, no-transform` to prevent proxy compression from buffering small fragments. It has no SSE events, JSON framing or completion marker. A network chunk is not a sentence, model token or character boundary: decode with streaming `TextDecoder`, flush it at EOF, and append decoded text in order.

Before the first text, validation errors and upstream failures return JSON. After streaming has started, a genuine upstream failure can append `（连接中断了，请再发一次）` after the partial answer. HTTP remains 200 and there is no machine-readable success flag. Do not automatically resend a failed partial reply as complete history.

Plain-text mode never includes model thinking. With a thinking model, the first byte is sent only after thinking ends and answer text begins, so the response can stay silent for a long time.

### Reasoning mode

Add `"reasoning": true` to show the upstream model's thinking:

```bash
curl -N http://127.0.0.1:3000/api/v1/tutoring/chat \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"解方程 x + 1 = 3。"}],"reasoning":true}'
```

The successful response is `200 application/x-ndjson; charset=utf-8` with the same `Cache-Control`. Each line is one complete JSON event:

```text
{"type":"reasoning","text":"先移项，"}
{"type":"reasoning","text":"两边减1。"}
{"type":"text","text":"**思路**：利用等式的性质……"}
{"type":"error","code":"STREAM_INTERRUPTED","message":"连接中断了，请再发一次"}
```

- `reasoning`: thinking text, sent only when the configured model/provider returns it (for example `reasoning_content`). A model without thinking returns only `text` events, so the same client works for both.
- `text`: answer text. Concatenate the `text` events in order to get the complete answer.
- `error`: the stream broke after output started. It replaces the plain-text interruption notice; treat the reply as incomplete.

Consecutive upstream deltas of the same type are merged before they are written, so one event usually carries more than one provider delta. The first delta is sent at once so output starts without delay; after that an event is flushed once it holds about 256 bytes of text, 50 ms after its first delta, when the type switches, and when the stream ends or breaks. Event types, order and the concatenated text are unchanged; do not depend on how text is split across events. Operators can tune the window with `NDJSON_FLUSH_MS` (see [production safeguards](production-safeguards.md)); plain-text mode is not affected.

Thinking counts as output: the response starts with the first `reasoning` event instead of waiting for answer text. Errors before the first event are still returned as JSON with the usual status codes. A network chunk may split or join lines; buffer until `\n` before parsing. Send only the concatenated `text` back as assistant history, never the thinking. This service does not turn thinking on or off; whether it appears depends on the configured model and provider.

Pass an `AbortSignal` to `fetch`, or close the HTTP connection, to cancel. Cancellation before or during output reaches the request-scoped model signal and releases local stream/listener resources. Another request remains independent. Remote work stops only if the provider honors cancellation. No interrupted-error notice is added for intentional cancellation.

## Choosing a model

The service can run several models. Without a `model` field every request starts with the administrator's default model and falls back to the next enabled model if the call fails before its first output (and, for chat streams, if no text or thinking arrives within the configured wait). Once output has started there is no switch. See [multiple models and fallback](production-safeguards.md#多模型与自动切换).

List the models a caller may choose, in priority order (the first is the default):

```bash
curl http://127.0.0.1:3000/api/v1/models
# {"models":[{"id":"qwen","label":"通义 VL"},{"id":"doubao","label":"豆包视觉"}]}
```

The response has only ids and display names: no provider URLs, model names or keys. It reflects the current `/admin` settings, so a disabled model is absent. A deployment without `LLM_MODELS` lists one model with id `default`.

Chat, recognition and structured solving accept an optional `"model": "<id>"`. A pinned request uses **only that model**: it does not fall back, so a provider failure returns the usual `502`. Use it to compare models or to work around a default you know is down. An id that is not currently enabled returns `400 MODEL_UNAVAILABLE` before any model call or quota use; an id that is not lowercase letters, digits and hyphens (max 32) returns `400 INVALID_REQUEST`. The id is not stored in conversation history; send it with every request that should use it.

## Runnable Node client

Node 22/24, without extra runtime packages:

```bash
node examples/tutoring-client.mjs http://127.0.0.1:3000 --text '解方程 x + 1 = 3。'
node examples/tutoring-client.mjs http://192.168.20.31:3010/tutor --image ./problem.jpg
```

The example sends the original question/image directly, then three ordinary follow-ups. It preserves URL prefixes, completed history and original images, decodes UTF-8 incrementally and handles errors/cancellation. Ctrl-C cancels the current call. Failed or cancelled turns are not committed, although partial text may already have been displayed. History lives only in process memory.

```js
import { createClient, createConversation } from './examples/tutoring-client.mjs';

const client = createClient('http://192.168.20.31:3010/tutor');
const conversation = createConversation(client);
const abort = new AbortController();
await conversation.send('解方程 x + 1 = 3。', {
  signal: abort.signal,
  onText: piece => process.stdout.write(piece),
});
await conversation.send('请详细说明第二步。');
```

One conversation serializes sends to keep history ordered. The browser likewise uses direct chat, retains completed history in memory, and offers stopping generation or starting a new conversation.

## Optional recognition and structured solving

Recognition accepts exactly one nonempty input: `{ "text": "x + 1 = 3" }` or `{ "image": "data:image/png;base64,..." }`. Text is trimmed and limited to 2,000 Unicode code points. The response is only `{ "subject": "数学", "question": "x + 1 = 3" }`. The model is asked to transcribe, not solve; model correctness is not guaranteed.

Structured solving accepts:

```json
{ "subject": "数学", "question": "x + 1 = 3" }
```

`subject` is a required string up to 20 Unicode code points; empty/custom subjects are accepted and whitespace is preserved. `question` is trimmed, required and nonempty, with a 4,000-code-point limit. Optional `image` uses the same data-URL/length contract. For photographed geometry, send the original image as well; the solve prompt treats it as authoritative for diagram conditions.

The answer is returned directly:

```json
{
  "answer": "x=2",
  "steps": "等式两边同时减去1，得到 x=2。",
  "points": "一元一次方程、等式的性质"
}
```

`answer`, `steps` and `points` are strings. The model must return both a usable answer and nonempty solution steps; an answer-only or blank-steps result returns `502 SOLVE_FAILED`. A missing knowledge-point section becomes an empty string. No encrypted state is created. To continue with chat, send the original question and detailed solution as ordinary user/assistant history, plus the next user message.

## Validation and errors

The application accepts JSON bodies up to and including 8,388,608 bytes (8 MiB), for both declared and streamed bodies. Oversized bodies return 413 before a model call. Field string limits count Unicode code points; the JSON body limit counts bytes. Image validation checks the supported data-URL prefix and field length, not complete base64 data or valid image pixels. An upstream model can still reject an accepted image.

Errors use `{ "error": { "code": "INVALID_REQUEST", "message": "..." } }`:

| Status/code | Meaning |
|---|---|
| `400 INVALID_REQUEST` | Malformed JSON, missing fields, invalid role/history/type or exceeded field limit; no model call. |
| `400 REQUEST_CANCELLED` | A request is cancelled before response streaming begins. |
| `413 PAYLOAD_TOO_LARGE` | JSON body exceeds 8 MiB; no model call. |
| `400 MODEL_UNAVAILABLE` | The requested `model` is not an enabled model; no model call. |
| `422 PROBLEM_UNRECOGNIZED` | Optional recognition cannot find a usable question. |
| `429 RATE_LIMITED` | Shared per-client frequency limit reached; wait for the `Retry-After` seconds before retrying. |
| `429 LLM_DAILY_LIMIT` | Persistent global model-call quota exhausted; resets at UTC midnight. |
| `502 SOLVE_FAILED` | Optional structured solving returns no usable answer or no solution steps. |
| `502 LLM_UNAVAILABLE` | Genuine model/provider failure before a successful response. |

Internal provider details and server credentials are not returned in the error envelope. Gateway failures may have a different format. Recognition and solving also forward request cancellation to the model.

Production defaults are 30 requests per client per 60 seconds, 1,000 model-call attempts per UTC day across all modules, and 4,096 output tokens per model call. Failed attempts and retries consume daily quota. These settings and proxy identity rules are described in [production safeguards](production-safeguards.md).

## Deployment and verification

Use Portal backend → published web port → private backend → model provider. For Docker, publish only `3010:3000`; keep backend port 8787 private. The base URL is `http://<host>:3010`, or `http://<host>:3010/tutor` for a separately built prefixed image. See [Docker deployment](deploy-docker.md) for build-time paths and gateway configuration. Next's proxy timeout is 180 seconds; an external 300-second timeout does not extend it.

Keep model credentials and provider configuration on the server. The integrating application/gateway owns authentication, access control and cancellation forwarding. This API stores no conversations and adds no service authentication or browser CORS. Clients retain their own questions, images and history; restarting the backend does not require an encryption key.

Run from the repository root:

```bash
npm test
npm run typecheck
npm run verify:public-api -- /absolute/path/to/logs
```

The public-path check rebuilds this checkout twice (root and `/tutor`), starts real Hono and standalone Next processes on ephemeral loopback ports and uses a synthetic model without live credentials. It covers direct text/image answers and follow-ups, optional JSON operations, actual Node CLI runs, browser request shape/static assets, gated incremental output, gzip negotiation, errors, abort/disconnect and concurrent isolation. Its processes are stopped afterward. This does not test a Docker image or a live model provider.
