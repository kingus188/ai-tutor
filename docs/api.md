# Tutoring API

Recognize a problem, solve it into an opaque encrypted token, then send that token with the conversation history to the tutor. All three operations use `POST` with a JSON body and `Content-Type: application/json`. Recognition and solving return JSON; successful chat returns incremental UTF-8 plain text. The examples use synthetic questions and contain no credentials or real solution tokens.

Use the public **web port**, for example `http://192.168.20.31:3010` with Docker mapping `3010:3000`. Keep backend port 8787 private. If the image was built with `BASE_PATH=/tutor`, use `http://192.168.20.31:3010/tutor` as the base URL and `/tutor/api/v1/...` as the public API paths. The prefix is removed by Next's rewrite before forwarding to the backend. See [Docker deployment](deploy-docker.md) for build-time configuration and gateway settings.

| Step | Path relative to the base URL | Successful response |
| --- | --- | --- |
| Recognize | `/api/v1/problems/recognize` | `200` JSON `{ subject, question }` |
| Solve | `/api/v1/problems/solve` | `200` JSON `{ token }` |
| Tutor | `/api/v1/tutoring/chat` | `200` `text/plain; charset=utf-8` stream |

## Recognize a problem

`POST /api/v1/problems/recognize`

Send exactly one nonempty input: typed `text` or an `image` data URL.

```json
{ "text": "Solve x + 1 = 3." }
```

For a photograph, send an image instead:

```json
{ "image": "data:image/png;base64,<base64 image bytes>" }
```

The image placeholder must be replaced before making a request. Supported prefixes are `data:image/jpeg;base64,`, `data:image/png;base64,` and `data:image/webp;base64,` (case sensitive).

| Field | Current validation |
| --- | --- |
| `text` | Optional string, trimmed before validation; at most 2,000 Unicode code points after trimming. |
| `image` | Optional string; supported data URL prefix and at most 6,000,000 Unicode code points. |

Exactly one of the parsed values must be nonempty. Whitespace-only text by itself fails; empty or whitespace-only text alongside a valid image is accepted. Both nonempty inputs, neither input, wrong types and `null` fail with `400 INVALID_REQUEST`. An explicitly supplied empty image fails the image-prefix check even when text is present. Unknown object fields are ignored.

A successful response is `200` with exactly these keys:

```json
{ "subject": "数学", "question": "Solve x + 1 = 3." }
```

The model supplies the recognized subject and question. The prompt suggests school subjects, but the API does not enforce a subject enumeration. The response contains neither a token nor separate answer, steps or knowledge-point fields. Recognition asks the model to transcribe rather than solve; this does not guarantee model correctness or prevent arbitrary model text from containing an answer.

## Solve a recognized problem

`POST /api/v1/problems/solve`

Send the recognized fields, retaining the original image for a photographed problem:

```json
{ "subject": "数学", "question": "Solve x + 1 = 3." }
```

| Field | Current validation |
| --- | --- |
| `subject` | Required string, at most 20 Unicode code points. It is not trimmed, may be empty and is not an enum. |
| `question` | Required string, trimmed before validation; 1–4,000 Unicode code points after trimming. |
| `image` | Optional original image, with the same prefixes and 6,000,000-code-point limit as recognition. |

Unknown object fields are ignored. Missing required fields, wrong types, a blank trimmed question or exceeded limits return `400 INVALID_REQUEST` without calling the model.

For photographed geometry, pass `image` again: the server does not retain the recognition image. The solve prompt tells the model to treat the original image as authoritative when its diagram conflicts with recognized text. This is prompt guidance rather than a guarantee of a correct solution.

A successful response is `200` with exactly one key:

```json
{ "token": "<opaque solution token>" }
```

Replace the placeholder with the returned string in subsequent tutoring requests. The JSON response does not expose the standard answer, steps or knowledge points as plaintext.

## Chat with the tutor

`POST /api/v1/tutoring/chat`

```json
{
  "token": "<opaque solution token returned by solve>",
  "messages": [
    { "role": "user", "content": "我准备好了，请开始引导我做这道题。" }
  ]
}
```

| Field | Current validation |
| --- | --- |
| `token` | Required nonempty string returned by solve, sent unchanged. Invalid/tampered encrypted state fails before streaming. |
| `messages` | Required array with 1–80 entries. Send the full conversation history in order on every request. |
| `messages[].role` | Exactly `user` or `assistant`; caller-supplied `system` and `tool` roles are rejected. |
| `messages[].content` | Required string, at most 2,000 Unicode code points; may be empty and is not trimmed. |
| `messages[].image` | Optional image data URL with the prefixes and 6,000,000-code-point limit described below. |

Unknown object fields are ignored. The schema does not require alternating roles or a final user entry. The normal client workflow sends a new user message last, then appends the completed assistant reply locally. The server stores no conversation history. Preserve all prior user/assistant entries; do not silently discard turns when reaching the 80-entry limit. Start a new problem or choose an explicit history policy. A model reply longer than the per-message limit cannot be resent unchanged as history; the caller must handle that limit too.

Only an image on the **final history entry**, when that entry has role `user`, is forwarded as an image. Earlier user-image entries become text prefixed with `（学生上传过一张草稿图片）`; their original content is retained. Assistant images are ignored by model conversion (but still must pass request validation). There is no backward search for a more recent user image when the final entry is an assistant. A final user image with empty content gets the default text `这是我的草稿，帮我看看哪里错了`.

A hint is ordinary user text, such as `我有点卡住了，给我一点提示。`. To request the complete solution, send exactly **`【查看完整解答】`**, the value of `TUTOR_COMMANDS.fullSolution` in `packages/shared/src/constants.ts`, as a user message. Retain both requests and their replies in history. The server's prompt asks for gradual hints and for a full solution only after that command. These are prompt-driven behaviors: neither model correctness nor enforced answer hiding is guaranteed.

### Read text incrementally

The server waits for the first model text before starting a successful response. A client can read that text while later generation is still pending. The body is UTF-8 text with no SSE events, `data:` lines, JSON objects or completion markers. Network chunks can split a character, combine model fragments or divide them differently. Use a streaming `TextDecoder` and flush it at EOF; concatenate decoded pieces into one assistant reply. A clean EOF ends the HTTP body but supplies no separate model-success flag.

Successful chat responses set `Cache-Control: no-store, no-transform`. Preserve that header: it keeps Next's proxy compression from buffering small replies when clients negotiate gzip, and tells intermediaries not to transform/cache this stream. External gateways must also keep buffering disabled.

Before the first text, invalid input/token and genuine upstream failures use the JSON error envelope described below:

| Status / code | Meaning |
| --- | --- |
| `400 INVALID_REQUEST` | Malformed JSON, invalid token field, role, history, content or image; no model call. |
| `400 PROBLEM_TOKEN_INVALID` | Nonempty token cannot be decrypted/authenticated; no model call. |
| `400 REQUEST_CANCELLED` | Intentional cancellation before text, only when a response remains possible. |
| `413 PAYLOAD_TOO_LARGE` | Application body exceeds 8 MiB; no model call. |
| `502 LLM_UNAVAILABLE` | Genuine model/SDK failure before the first text. |

After text has started, headers cannot be replaced with a JSON error. On a genuine upstream failure the server retains the partial reply, appends the exact plain text `\n\n（连接中断了，请再发一次）`, and closes the stream. This notice is part of the text, not a separate machine-readable event. A transport failure may instead make the HTTP reader reject with only partial output. Choose an explicit retry/history policy rather than automatically retrying a partially delivered reply.

Abort the HTTP request when the caller no longer needs it. This reaches the per-request model operation before or during output and releases local streaming resources. Intentional cancellation adds no interrupted notice and is not logged as an upstream failure. A disconnected client may receive no response; already delivered bytes cannot be withdrawn. Other requests are unaffected. Provider support determines whether its remote work actually stops.

## Runnable Node client

The [client example](../examples/tutoring-client.mjs) runs on Node 22 or 24 without extra packages. From the repository root, point it at your deployed web port:

```bash
node examples/tutoring-client.mjs http://192.168.20.31:3010 --text '解方程 x + 1 = 3。'
# Image input; the original image is also passed to solve:
node examples/tutoring-client.mjs http://192.168.20.31:3010 --image ./problem.png
# For an application image built with BASE_PATH=/tutor:
node examples/tutoring-client.mjs http://192.168.20.31:3010/tutor --text '解方程 x + 1 = 3。'
```

It recognizes, solves, opens chat, sends a follow-up, requests a hint, then sends the exact full-solution command. It prints replies as they arrive and never decodes or prints the token. Its follow-up is demonstration text; adapt it to the student and question in a real integration. Press **Ctrl-C** to abort recognition, solving or chat. The example keeps completed turns in memory, serializes sends within a conversation, and leaves failed/cancelled turns uncommitted so they can be retried explicitly. Partial text may already have been displayed. Process exit loses this history; durable storage belongs to the caller.

The module also exports `createClient`, `createConversation` and `runExample`. For an application-controlled cancellation path:

```js
import { createClient, createConversation } from './examples/tutoring-client.mjs';

const client = createClient('http://192.168.20.31:3010/tutor');
const problem = await client.recognize({ text: '解方程 x + 1 = 3。' });
const { token } = await client.solve(problem);
const conversation = createConversation(client, token);
const controller = new AbortController();
const pending = conversation.send('请给我一个提示。', {
  signal: controller.signal,
  onText: (piece) => process.stdout.write(piece),
});
// In your cancel/disconnect handler: controller.abort();
await pending;
```

`ApiError` exposes `status` and `code` for application JSON errors; non-JSON gateway errors use `HTTP_ERROR`. Network and abort errors reject normally. The example does not automatically retry, store credentials or provide Portal authentication.

## Limits and image handling

String limits count Unicode code points, not UTF-8 bytes, JavaScript UTF-16 code units or visible characters. For example, `😀` counts as one code point, while a visible symbol composed of multiple code points counts each separately. Recognition text and tutoring message content have a limit of 2,000 code points; the solve question has a limit of 4,000. Trimming applies to recognition text and solve question, not subject or image.

The application accepts request bodies up to **8 MiB (8,388,608 bytes)** inclusive. A larger body returns `413 PAYLOAD_TOO_LARGE` before model generation, including a streamed body without a known content length. The body limit includes JSON syntax and all fields, including ignored fields. A valid image field may therefore still exceed the whole-request limit when combined with other data.

Image validation checks the prefix and field length. It does not fully decode base64 or validate image pixels, dimensions or whether the content matches the claimed media type. The model SDK/provider can reject content after schema validation. The server forwards the supplied image content to the model; it does not resize it. Compress photographs before sending them.

A reverse proxy may enforce its own byte limit, timeout or error format before the request reaches the application. The example Nginx configuration uses 10 MiB, which does not raise the application's 8 MiB limit. Do not rely on a gateway rejection having the JSON shape below.

## Problem JSON errors and cancellation

Application errors have exactly this envelope:

```json
{ "error": { "code": "INVALID_REQUEST", "message": "缺少题目" } }
```

Use the HTTP status and code for control flow. Messages are human-facing, commonly Chinese, and validation messages can vary with the failing field. No upstream exception, credential or stack trace is included in the JSON error.

| Status / code | Applies to | Meaning |
| --- | --- | --- |
| `400 INVALID_REQUEST` | Both | Malformed JSON, invalid object/fields, input-choice violation or field limit exceeded; no model call. |
| `400 REQUEST_CANCELLED` | Both | Caller aborted model generation and a response can still be delivered. |
| `413 PAYLOAD_TOO_LARGE` | Both | Application body limit exceeded; no model call. |
| `422 PROBLEM_UNRECOGNIZED` | Recognize | Model reported an unrecognizable problem or returned no nonempty question. The message can contain its recognition reason. |
| `502 SOLVE_FAILED` | Solve | Model returned no usable answer; no token is issued. |
| `502 LLM_UNAVAILABLE` | Both | Model/SDK generation failed; internal exception details are hidden. |

Pass an abort signal to the HTTP client and abort it when the operation is no longer needed. Each JSON route passes its request signal to model generation. An intentional abort maps to `REQUEST_CANCELLED` when a response remains possible and is not logged as an upstream failure. A disconnected caller may receive no response. Cancellation is scoped to that request; another request can finish normally. Whether a remote provider stops its own work depends on its support for cancellation.

## Keep the token opaque

The solution token carries AES-256-GCM encrypted and authenticated problem state: subject, question, standard answer, steps and knowledge points. It is opaque state, **not caller authentication or authorization**. Keep it unchanged; do not parse, modify or depend on its internal format. Tampering or using a different encryption secret prevents opening it.

There is no built-in token expiry and no server-side solution session or conversation store. A fresh server process using the same `SOLUTION_SECRET` can still open an old token. Changing that secret invalidates old tokens. Keep the token, original image and later conversation history on the caller side as needed; neither JSON operation stores them for later requests.

Keep `SOLUTION_SECRET`, model API credentials and provider configuration on the server. The API adds no service-authentication scheme: the integrating application owns access control and secure deployment. Token encryption does not establish model correctness or replace that access control.

## Deployment boundary and verification

The intended path is Portal backend → host port 3010 → container web port 3000 → private backend → model provider. Keep `LLM_API_KEY`, provider configuration and `SOLUTION_SECRET` server-side. This server-to-server integration adds no browser CORS, service authentication, token expiry or conversation persistence. The integrating application/gateway owns authentication, authorization, access control and cancellation forwarding. A LAN connection alone does not supply those controls.

Next's proxy timeout is 180 seconds. An external Nginx hop should disable buffering and retain `proxy_read_timeout 300s` and `proxy_send_timeout 300s`; every hop must pass text incrementally and close its upstream request on caller disconnect. The shortest timeout in the chain still limits a request. Gateway body/error limits can differ from the application's limits.

Run `npm test` and `npm run typecheck` for the mocked contracts and existing consumers. For the built public path, in a **disposable checkout** after `npm ci`:

```bash
npm run verify:public-api -- /tmp/ai-tutor-public-check
```

This rebuilds that checkout's `.next` twice (root and `/tutor`), starts real Hono and standalone Next processes on ephemeral loopback ports, and uses a mocked model with no live credentials. It exercises text/image recognize→solve→chat, complete follow-up/hint/command history, the existing browser opening shape, static assets, gated incremental output, JSON errors, upstream failure, abort/disconnect before and during output, and concurrent isolation. It saves build/server logs and a scenario result file, and stops its own processes/connections. Client tests separately split UTF-8 at every byte boundary and verify EOF flushing. This checks the built public proxy; it does not validate a Docker image or a real provider. Run the container path separately when a Docker daemon is available, and report unavailable container coverage explicitly.
