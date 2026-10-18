# Problem API

The JSON API recognizes a problem, then solves it into an opaque encrypted token. Both operations use `POST` with a JSON body and `Content-Type: application/json`. Successful responses and errors have a JSON content type. The examples use synthetic questions and contain no credentials or real solution tokens.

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

## Limits and image handling

String limits count Unicode code points, not UTF-8 bytes, JavaScript UTF-16 code units or visible characters. For example, `😀` counts as one code point, while a visible symbol composed of multiple code points counts each separately. Recognition text and tutoring message content have a limit of 2,000 code points; the solve question has a limit of 4,000. Trimming applies to recognition text and solve question, not subject or image.

The application accepts request bodies up to **8 MiB (8,388,608 bytes)** inclusive. A larger body returns `413 PAYLOAD_TOO_LARGE` before model generation, including a streamed body without a known content length. The body limit includes JSON syntax and all fields, including ignored fields. A valid image field may therefore still exceed the whole-request limit when combined with other data.

Image validation checks the prefix and field length. It does not fully decode base64 or validate image pixels, dimensions or whether the content matches the claimed media type. The model SDK/provider can reject content after schema validation. The server forwards the supplied image content to the model; it does not resize it. Compress photographs before sending them.

A reverse proxy may enforce its own byte limit, timeout or error format before the request reaches the application. The example Nginx configuration uses 10 MiB, which does not raise the application's 8 MiB limit. Do not rely on a gateway rejection having the JSON shape below.

## Errors and cancellation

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
