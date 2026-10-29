# Direct-answer API

Submit text or a problem image directly to chat and receive a detailed worked solution as a UTF-8 stream, starting with the first reply. No recognition, structured solve, encrypted solution or special answer command is required first. On the native public listener/Next proxy, chat, recognition and structured solving use `POST`, `Content-Type: application/json` and `X-Requested-With: ai-tutor`.

All native public `/problems/*` and `/tutoring/*` operations below require a valid `ai_tutor_session` cookie, checked by the server. Sign in first; see [Accounts and permissions](auth.md#http-api) for registration, login and session renewal. Conversation history belongs to the current user; account administration additionally requires an administrator. The [Ruoyu BFF private compatibility listener](#ruoyu-bff-private-compatibility-listener) uses a separate port and stateless contract; it does not bypass authentication on the public listener or Next.

## Migration from v0.1.1 to v0.1.2

v0.1.2 removed the encrypted-solution API: the structured solve response became `{ answer, steps, points }`, and `SOLUTION_SECRET` is no longer required or used. An old encrypted value cannot restore the question in this implementation.

The native public API also requires login and persists conversations. Upgrade the frontend and backend together, including external session clients: log in, keep the cookie, omit `conversationId` on the first turn, read `X-Conversation-Id` from the response, then send that id and only the latest user message. The server loads completed history and original images. Existing `AUTH_DATABASE_PATH` is reused; its two tutoring tables initialize automatically, with no new required configuration. Earlier in-memory conversations are not imported automatically.

The `/api/v1` paths are retained. Unknown object keys are stripped, so sending a legacy `token` field does not restore the old behavior.

| Method | Operation | Path | Successful response |
|---|---|---|---|
| POST | Direct chat | `/api/v1/tutoring/chat` | `200 text/plain; charset=utf-8` plus `X-Conversation-Id` |
| GET | Saved conversations | `/api/v1/tutoring/conversations` | `200` JSON `ConversationSummary[]` |
| GET | Saved conversation detail | `/api/v1/tutoring/conversations/:id` | `200` JSON `ConversationDetail` |
| POST | Optional recognition | `/api/v1/problems/recognize` | `200` JSON `{ subject, question }` |
| POST | Optional structured solve | `/api/v1/problems/solve` | `200` JSON `{ answer, steps, points }` |

## Ruoyu BFF private compatibility listener

Ruoyu.Study User Portal authenticates users in its own BFF and sends the complete current conversation, including original user images, on every call. The existing BFF creates upstream requests without forwarding browser credentials or browser-origin headers. Its source and frontend remain unchanged; this integration uses the existing URL setting, with no new BFF code or configuration keys.

| Server | Configuration | Value |
|---|---|---|
| AI Tutor backend | `RUOYU_COMPAT_PORT` | Integer `0..65535`; default `0` disables the listener. A value greater than zero starts a separate listener and must differ from `PORT`, for example `8788` with native `PORT=8787`. |
| AI Tutor backend | `RUOYU_COMPAT_HOST` | Listener IP, default `0.0.0.0` so a Docker-published port is reachable. Use `127.0.0.1` for loopback-only access. |
| AI Tutor backend | `RUOYU_COMPAT_ALLOWED_IPS` | Comma-separated IPs/CIDRs matched against the TCP peer address; required when the host is not loopback. Loopback peers are always allowed; other sources get `403 CLIENT_REJECTED`. |
| Ruoyu User Portal backend | Existing `AiTutorService:Url` (`AiTutorService__Url` environment form) | Base URL such as `http://<ai-tutor-host>:8788/` for a published port, or `http://127.0.0.1:8788` when both processes share the host/network namespace. Do not append `/api/v1`; the BFF appends operation paths. |
| Existing Ruoyu startup script | `AI_TUTOR_URL` | Where that script is used, its existing mapping supplies `AiTutorService__Url`; this is not an additional AI Tutor setting. |

Deploy an AI Tutor build implementing this listener; setting the variable alone cannot add it to an older build. The usual AI Tutor model/account/bootstrap settings remain required. Configure the port, update the BFF's existing upstream URL, then restart/recreate the affected processes to load configuration. With Docker, set the allowlist and publish the port; no extra gateway is needed. See the [Docker deployment](deploy-docker.md#private-ruoyu-bff-compatibility-listener).

The private listener requires **no Bearer token or Cookie** and no `X-Requested-With`; POST requests require `Content-Type: application/json`. It rejects any request containing `Origin` or `Sec-Fetch-Site`, even `Sec-Fetch-Site: same-origin`, `same-site` or `none`, to prevent localhost browser abuse. This is a browser defense, not authentication for arbitrary network clients; network clients are limited by `RUOYU_COMPAT_ALLOWED_IPS` (or loopback-only binding). Never expose this listener through public reverse-proxy routes or Next; keep the native public listener's cookie/CSRF checks unchanged. An optional private gateway must allow only the BFF source and deny all others, and must preserve these headers so the listener can reject them.

Only these routes are available on the private listener:

| Method | Path | Successful response |
|---|---|---|
| GET | `/health` | JSON `{ "ok": true }` |
| GET | `/api/v1/models` | JSON `{ "models": [{ "id", "label" }] }` |
| POST | `/api/v1/problems/recognize` | JSON `{ subject, question }` |
| POST | `/api/v1/problems/solve` | JSON `{ answer, steps, points }` |
| POST | `/api/v1/tutoring/chat` | Plain UTF-8 text by default; NDJSON when `reasoning: true`; no `X-Conversation-Id` |

No account, administrator, learning or saved-conversation API is mounted. Requests retain the same input validation, **8 MiB** body limit, per-client rate limits, model selection/fallback, output limits and daily model quota. Chat accepts 1–80 user/assistant messages, user content up to 2,000 characters, assistant content up to 20,000, and JPEG/PNG/WebP data URLs up to 6,000,000 characters including the prefix. The full resent history must fit these limits; the server does not silently truncate it.

Chat sends `{messages:[...],reasoning:true}` with all completed user/assistant history plus the latest user input, preserving images on their original user entries. It is stateless: no tutoring conversations, messages or durable checkpoints are persisted to the database. `conversationId` is not accepted. Retry by resending the previous completed history and failed input; no cross-request durable recovery or saved-history lookup is available. Model-usage/quota metadata still follows the existing usage policy, so stateless chat does not mean the whole application stops using its database.

For a same-network-namespace example with `RUOYU_COMPAT_PORT=8788`:

```bash
curl --fail-with-body http://127.0.0.1:8788/health
curl --fail-with-body http://127.0.0.1:8788/api/v1/models
curl -N --fail-with-body http://127.0.0.1:8788/api/v1/tutoring/chat \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"解方程 x + 1 = 3。"},{"role":"assistant","content":"两边减去 1，得到 x = 2。"},{"role":"user","content":"为什么两边都可以减 1？"}],"reasoning":true}'
```

Response bodies, NDJSON `reasoning`/`text`/`error` events, JSON errors before first output and cancellation follow the stream contracts below; the saved-conversation lifecycle does not apply. Ruoyu's existing BFF error allowlist can map upstream `429` rate/quota failures to `502 AI_TUTOR_UPSTREAM_ERROR`; inspect the upstream status when diagnosing a generic browser error.

The remaining login, cookie, `conversationId` and saved-history examples describe the **native public API**.

## Login for curl examples

Export `AUTH_USERNAME` and `AUTH_PASSWORD` for an existing account before running these commands. These are client credentials, separate from first-start `AUTH_ADMIN_*` configuration. Node serializes them as JSON without embedding a password in the command. Keep the cookie jar private and remove it after use. Use the HTTPS URL when the server sets Secure cookies; local HTTP requires `AUTH_COOKIE_SECURE=false`.

```bash
BASE_URL=http://127.0.0.1:3000 # Add /tutor for a prefixed build
COOKIE_JAR=$(mktemp)
: "${AUTH_USERNAME:?Export AUTH_USERNAME}"
: "${AUTH_PASSWORD:?Export AUTH_PASSWORD}"
node -e 'process.stdout.write(JSON.stringify({username: process.env.AUTH_USERNAME, password: process.env.AUTH_PASSWORD}))' |
  curl --fail-with-body -c "$COOKIE_JAR" "$BASE_URL/api/v1/auth/login" \
    -H 'Content-Type: application/json' \
    -H 'X-Requested-With: ai-tutor' \
    --data-binary @-
```

The login response sets an HttpOnly cookie. All following protected curl requests reuse it with `-b "$COOKIE_JAR"`; POST requests also send JSON and the custom header. GET history requests need the cookie only. The model catalog is public.

## Direct chat

```bash
CHAT_HEADERS=$(mktemp)
curl -N --fail-with-body "$BASE_URL/api/v1/tutoring/chat" \
  -b "$COOKIE_JAR" -D "$CHAT_HEADERS" \
  -H 'Content-Type: application/json' \
  -H 'X-Requested-With: ai-tutor' \
  -d '{"messages":[{"role":"user","content":"解方程 x + 1 = 3。"}]}'
CONVERSATION_ID=$(awk 'tolower($1)=="x-conversation-id:" {gsub("\r", "", $2); print $2}' "$CHAT_HEADERS")
```

The first request creates a conversation without a `conversationId`. `X-Conversation-Id` identifies it for later requests; receiving the header alone does not mean the turn has been saved.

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

For a follow-up, send the returned id and only the new user message:

```bash
curl -N --fail-with-body "$BASE_URL/api/v1/tutoring/chat" \
  -b "$COOKIE_JAR" \
  -H 'Content-Type: application/json' \
  -H 'X-Requested-With: ai-tutor' \
  -d "{\"conversationId\":\"$CONVERSATION_ID\",\"messages\":[{\"role\":\"user\",\"content\":\"为什么两边都可以减1？\"}]}"
```

The server restores earlier questions, original user images and assistant answers from the current user's saved conversation. Compatibility clients may resend an exact saved prefix, but a changed or stale prefix returns `409 CONVERSATION_CONTEXT_MISMATCH`; clients should use the single-message form above.

### Saved conversations

```bash
curl --fail-with-body -b "$COOKIE_JAR" "$BASE_URL/api/v1/tutoring/conversations"
curl --fail-with-body -b "$COOKIE_JAR" "$BASE_URL/api/v1/tutoring/conversations/$CONVERSATION_ID"
```

The list is an array, not a paginated envelope. It includes only the current user's conversations with at least one completed turn, newest update first. Each summary has `{ id, title, createdAt, updatedAt }`; timestamps are ISO strings. Detail adds `messages` in order, containing `{ role, content, image? }`. Another user's id and an unknown id both return `404 CONVERSATION_NOT_FOUND`.

After a successful model completion, the server transactionally appends this turn's user text/image and assistant answer together. Reasoning is display-only: it is neither persisted nor used as follow-up history. Failed, interrupted or cancelled turns do not append messages; a first-turn empty shell can retain its id for retry but stays out of the list. Concurrent turns for one id return `409 CONVERSATION_BUSY`; a changed revision prevents a stale commit. The browser's “历史” button restores saved conversations, and “新题” resets the active view without deleting earlier history.

### Durable recovery

Chat execution uses `@earendil-works/pi-durable` without changing the response protocol. Following an unexpected server-process exit, resend the unfinished user message with the same conversation id and model selection. The server reuses the admitted receipt; if the SDK already committed the answer, it repairs the public-history projection without another model call. An unfinished model request may be resent and consume quota again. Discard the earlier partial response rather than appending it to the recovered response. Explicit cancellation and HTTP disconnect still cancel generation; failed/cancelled turns remain out of public history, although their execution checkpoints remain in the durable journal. Recovery is request-driven, not an automatic background run on startup. See [storage, migration and operational boundaries](durable-conversations.md).

### Chat request limits

| Field | Contract |
|---|---|
| `conversationId` | Optional UUID. Omit to create; send the returned id to continue a conversation owned by the current user. |
| `messages` | Required array of 1–80 entries. Normally one new user message; the assembled saved history plus incoming messages also has an 80-entry limit and is not silently truncated. |
| `reasoning` | Optional boolean. `true` switches the response to the [reasoning-mode](#reasoning-mode) NDJSON stream; omitted or `false` keeps plain text. |
| `model` | Optional model id from [`GET /api/v1/models`](#choosing-a-model). Omit it to use the default model with automatic fallback. |
| `role` | Only `user` or `assistant`; a follow-up contains one `user`. Client-supplied `system` and `tool` roles are rejected before any model call. |
| User `content` | Required string, up to 2,000 Unicode code points; whitespace is preserved. Empty text is allowed for image messages. |
| Assistant `content` | Required string in supplied first-turn/compatibility history, up to 20,000 Unicode code points. |
| `image` | Optional JPEG/PNG/WebP data URL, up to 6,000,000 characters including its prefix. |

Saved user images are forwarded with their original history entries so a later question can still refer to the diagram. Assistant images are ignored by the model. An empty-text user image gets a default instruction to solve the pictured problem. Keep each JSON request body within 8 MiB; saved history loaded by the server is not resent in a single-message follow-up. Start a new conversation when the assembled message count reaches the limit.

### Stream and cancellation

Successful chat is incremental plain UTF-8 text, with `Cache-Control: no-store, no-transform` to prevent proxy compression from buffering small fragments. It has no SSE events, JSON framing or completion marker. A network chunk is not a sentence, model token or character boundary: decode with streaming `TextDecoder`, flush it at EOF, and append decoded text in order.

Before the first output, validation errors and upstream failures return JSON. After streaming has started, a genuine upstream failure can append `（连接中断了，请再发一次）` after the partial answer. A persistence or session failure can append its error message instead. HTTP remains 200 and there is no machine-readable success flag in plain-text mode. Such turns are not saved; do not treat partial text as completed history. Reload the saved detail to check whether a turn was committed after an ambiguous disconnect.

Plain-text mode never includes model thinking. With a thinking model, the first byte is sent only after thinking ends and answer text begins, so the response can stay silent for a long time.

### Reasoning mode

Add `"reasoning": true` to show the upstream model's thinking:

```bash
curl -N --fail-with-body "$BASE_URL/api/v1/tutoring/chat" \
  -b "$COOKIE_JAR" \
  -H 'Content-Type: application/json' \
  -H 'X-Requested-With: ai-tutor' \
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
- `error`: streaming or persistence failed after output started. It replaces the plain-text error notice; treat the turn as incomplete or unsaved. Storage/revision/session failures can use codes such as `CONVERSATION_SAVE_FAILED` or `CONVERSATION_CONTEXT_MISMATCH`.

Consecutive upstream deltas of the same type are merged before they are written, so one event usually carries more than one provider delta. The first delta is sent at once so output starts without delay; after that an event is flushed once it holds about 256 bytes of text, 50 ms after its first delta, when the type switches, and when the stream ends or breaks. Event types, order and the concatenated text are unchanged; do not depend on how text is split across events. Operators can tune the window with `NDJSON_FLUSH_MS` (see [production safeguards](production-safeguards.md)); plain-text mode is not affected.

Thinking counts as output: the response starts with the first `reasoning` event instead of waiting for answer text. Errors before the first event are still returned as JSON with the usual status codes. A network chunk may split or join lines; buffer until `\n` before parsing. The server saves only concatenated `text` as the assistant answer, never thinking; follow-ups send only the new user message and id. This service does not turn thinking on or off; whether it appears depends on the configured model and provider.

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

The CLI reads `AUTH_USERNAME` and `AUTH_PASSWORD` from the environment, logs in and retains its session cookie. Export both for an existing account before running it. The example sends the original question/image directly, then three ordinary follow-ups. It preserves URL prefixes, decodes UTF-8 incrementally and handles errors/cancellation. Ctrl-C cancels the current call. Completed turns and original images are saved on the server; failed or cancelled turns are not committed, although partial text may already have been displayed.

```js
import { createClient, createConversation } from './examples/tutoring-client.mjs';

const { AUTH_USERNAME: username, AUTH_PASSWORD: password } = process.env;
if (!username || !password) throw new Error('Set AUTH_USERNAME and AUTH_PASSWORD');
const client = createClient('http://192.168.20.31:3010/tutor');
await client.login({ username, password });
const conversation = createConversation(client);
const abort = new AbortController();
await conversation.send('解方程 x + 1 = 3。', {
  signal: abort.signal,
  onText: piece => process.stdout.write(piece),
});
console.log('Conversation id:', conversation.id); // Read from X-Conversation-Id
await conversation.send('请详细说明第二步。'); // Sends id + this user message
const saved = await client.getConversation(conversation.id);
console.log(saved.messages);
```

One conversation serializes sends to keep history ordered and tracks its id as soon as the response header arrives. `client.listConversations()` returns the user's saved summary array; `client.getConversation(id)` reads owned detail. To continue an existing id in a later process after logging in, use `client.chat({ conversationId: id, messages: [{ role: 'user', content: '请再解释一次。' }] }, { onText })`. The browser offers login, stopping generation, “新题” (retains saved history), and “历史” to restore completed conversations.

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

`answer`, `steps` and `points` are strings. The model must return both a usable answer and nonempty solution steps; an answer-only or blank-steps result returns `502 SOLVE_FAILED`. A missing knowledge-point section becomes an empty string. No encrypted state is created. Recognition and structured solving require login but do not create a saved chat conversation. To chat about the problem, start a chat with the original question/image, then follow up using the returned conversation id.

## Validation and errors

The application accepts JSON bodies up to and including 8,388,608 bytes (8 MiB), for both declared and streamed bodies. Oversized bodies return 413 before a model call. Field string limits count Unicode code points; the JSON body limit counts bytes. Image validation checks the supported data-URL prefix and field length, not complete base64 data or valid image pixels. An upstream model can still reject an accepted image.

Errors use `{ "error": { "code": "INVALID_REQUEST", "message": "..." } }`:

| Status/code | Meaning |
|---|---|
| `400 INVALID_REQUEST` | Malformed JSON, missing fields, invalid role/history/type or exceeded field limit; no model call. |
| `400 REQUEST_CANCELLED` | A request is cancelled before response streaming begins. |
| `401 UNAUTHENTICATED` | No valid session cookie; sign in or renew the session. |
| `403 CSRF_REJECTED` | Missing/wrong `X-Requested-With`, or an explicit cross-site request. |
| `415 JSON_REQUIRED` | A protected POST is not sent as `application/json`. |
| `404 CONVERSATION_NOT_FOUND` | The id is unknown or belongs to another user. |
| `409 CONVERSATION_BUSY` | A turn for this id is already in progress. |
| `409 CONVERSATION_CONTEXT_MISMATCH` | Supplied history or stored revision changed; reload detail before retrying. A commit-time conflict is an in-stream error after HTTP 200. |
| `500 CONVERSATION_SAVE_FAILED` | Conversation storage failed. After streaming starts, this is an in-stream error and the turn is not saved. |
| `503 CONVERSATIONS_UNAVAILABLE` | The conversation repository is not configured. |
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

Keep model credentials and provider configuration on the server. The service validates account session cookies and enforces per-user history access. Integrations must forward the login cookie, POST protection headers, `X-Conversation-Id` response header and cancellation. Browser clients use the same-origin proxy; no cross-origin credential API is provided. Preserve and consistently back up `AUTH_DATABASE_PATH`, which contains both accounts and completed conversations/images; restarting the backend does not erase history. Deploy frontend/backend and external-client contract changes together. After finishing the curl examples, remove their temporary files with `rm -f "$COOKIE_JAR" "$CHAT_HEADERS"`.

Run from the repository root:

```bash
npm test
npm run typecheck
npm run verify:public-api -- /absolute/path/to/logs
```

The public-path check rebuilds this checkout twice (root and `/tutor`), starts real Hono and standalone Next processes on ephemeral loopback ports and uses a synthetic model without live credentials. It covers anonymous rejection, login cookies and POST protection headers, authenticated text/image answers and follow-ups, persisted history list/detail after backend restart, cross-user isolation, optional JSON operations, actual Node CLI runs, browser request shape/static assets, gated incremental output, gzip negotiation, errors, abort/disconnect and concurrent isolation. Its processes are stopped afterward. This does not test a Docker image or a live model provider.
