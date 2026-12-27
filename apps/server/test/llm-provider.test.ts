import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { generateText, stepCountIs, streamText, tool, wrapLanguageModel } from "ai";
import { z } from "zod";
import { createChatModel } from "../src/infra/llm/ai-sdk";
import { callLabel, callLogMiddleware, createCallLog } from "../src/infra/llm/call-log";
import { testDatabase } from "./support/database";

const usage = { input_tokens: 12, output_tokens: 3, total_tokens: 15 };
const answer = {
  id: "msg_1", role: "assistant", type: "message",
  content: [{ type: "output_text", text: "2", annotations: [] }],
};
const answerEvents = [
  { type: "response.output_item.added", output_index: 0, item: { ...answer, content: [] } },
  { type: "response.output_text.delta", output_index: 0, item_id: answer.id, delta: "2" },
  { type: "response.output_item.done", output_index: 0, item: answer },
  { type: "response.completed", response: { usage, output: [answer] } },
];

function sse(events: object[]) {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

test("output token caps use the model's supported wire field for generation and streaming", async () => {
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    requests.push({ ...input, path: request.url });
    if (request.url === "/v1/responses") {
      if (input.stream) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.end(sse(answerEvents));
      } else {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ id: "resp_1", output: [answer], usage }));
      }
    } else if (input.stream) {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({ id: "test", choices: [{ index: 0, delta: { content: "2" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    } else {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          id: "test",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "2" },
              finish_reason: "stop",
            },
          ],
        }),
      );
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    for (const [name, field, defaultEffort] of [
      ["gpt-6-luna", "max_output_tokens", "low"],
      ["gpt-6.1-terra", "max_output_tokens", "medium"],
      ["gpt-6.2-sol", "max_output_tokens", "medium"],
      ["gpt-6.3-astra", "max_output_tokens", "high"],
      ["gpt-5.6-sol", "max_output_tokens"],
      ["gpt-6-astra", "max_output_tokens"],
      ["gpt-6", "max_output_tokens"],
      ["gpt-9.1-mini", "max_output_tokens"],
      ["o3-mini", "max_completion_tokens"],
      ["MiniMax-M4", "max_completion_tokens"],
      ["gpt-4o", "max_output_tokens"],
      ["gpt-10", "max_output_tokens"],
      ["gpt-55", "max_output_tokens"],
      ["gpt-image-2", "max_tokens"],
      ["gpt-6-audio-preview", "max_completion_tokens"],
      ["gpt-4o-realtime-preview", "max_tokens"],
      ["qwen3-vl-plus", "max_tokens"],
    ] as const) {
      const model = createChatModel({
        apiKey: "test-only",
        baseURL: `http://127.0.0.1:${address.port}/v1`,
        model: name,
        requestOverrides: {
          max_tokens: 32768, max_completion_tokens: 65536,
          ...(!defaultEffort && name !== "gpt-4o" && { reasoning_effort: "low" }),
        },
      });
      for (const streaming of [false, true]) {
        const options = {
          model,
          prompt: "1+1",
          ...(name === "MiniMax-M4" && { providerOptions: { llm: { reasoningEffort: "xhigh" } } }),
          maxOutputTokens: 128,
          maxRetries: 0,
          abortSignal: AbortSignal.timeout(5000),
        };
        const text = streaming
          ? await streamText(options).text
          : (await generateText(options)).text;
        assert.equal(text, "2");
        const sent = requests.at(-1)!;
        if (field === "max_output_tokens") {
          assert.equal(sent.path, "/v1/responses");
          assert.equal(sent.store, false);
          assert.equal(sent.reasoning_effort, undefined);
          assert.equal(sent.max_tokens, undefined);
          if (name !== "gpt-4o")
            assert.equal((sent.reasoning as { effort: string }).effort, defaultEffort ?? "low");
        } else {
          assert.equal(sent.path, "/v1/chat/completions");
          assert.equal(sent.reasoning_effort, name === "MiniMax-M4" ? "xhigh" : "low");
          assert.equal(sent.max_output_tokens, undefined);
        }
        assert.equal(sent[field], 128, `${name}, streaming=${streaming}`);
        assert.equal(
          sent[field === "max_tokens" ? "max_completion_tokens" : "max_tokens"],
          undefined,
        );
      }
    }
    const model = createChatModel({
      apiKey: "test-only",
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      model: "o3-mini",
      requestOverrides: { max_tokens: 64, max_completion_tokens: 4096 },
    });
    await generateText({ model, prompt: "1+1", maxOutputTokens: 128 });
    assert.equal(requests.at(-1)!.max_completion_tokens, 64);
    assert.equal(requests.at(-1)!.max_tokens, undefined);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("GPT replays images, reasoning and tool results across stateless streaming requests", async (t) => {
  const requests: Record<string, unknown>[] = [];
  const reasoning = { type: "reasoning", id: "rs_1" };
  const call = { type: "function_call", id: "fc_1", name: "lookup", call_id: "call_1", arguments: "" };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ ...JSON.parse(body), path: req.url, auth: req.headers.authorization });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse(requests.length === 1 ? [
      { type: "response.output_item.added", output_index: 0, item: reasoning },
      { type: "response.output_item.done", output_index: 0, item: { ...reasoning, encrypted_content: "opaque" } },
      { type: "response.output_item.added", output_index: 1, item: call },
      { type: "response.function_call_arguments.delta", output_index: 1, item_id: call.id, delta: "{}" },
      { type: "response.output_item.done", output_index: 1, item: { ...call, arguments: "{}", status: "completed" } },
      { type: "response.completed", response: { usage } },
    ] : answerEvents));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const result = streamText({
    model: createChatModel({
      apiKey: "fixture", baseURL: `http://127.0.0.1:${address.port}/v1`, model: "gpt-6.2-sol",
      requestOverrides: {
        reasoning_effort: "low", max_tokens: 95, max_completion_tokens: 96, max_output_tokens: 84,
        temperature: 0.3, top_p: 0.1, store: true, previous_response_id: "bad", stream_options: {},
      },
    }),
    temperature: 0.7, maxOutputTokens: 128, maxRetries: 0,
    providerOptions: { llm: { reasoningEffort: "max" } },
    messages: [
      { role: "user", content: "first" },
      { role: "assistant", content: "earlier" },
      { role: "user", content: [
        { type: "text", text: "next" },
        { type: "file", data: "YWJj", mediaType: "image/png" },
      ] },
    ],
    tools: { lookup: tool({ inputSchema: z.object({ date: z.string().optional() }), execute: async () => "found" }) },
    stopWhen: stepCountIs(2),
  });
  assert.equal(await result.text, "2");
  assert.equal((await result.totalUsage).inputTokens, 24);
  assert.equal((await result.totalUsage).outputTokens, 6);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.path, "/v1/responses");
    assert.equal(request.auth, "Bearer fixture");
    assert.equal(request.store, false);
    assert.equal(request.stream, true);
    assert.equal(request.max_output_tokens, 84);
    assert.equal((request.reasoning as { effort: string }).effort, "max");
    for (const key of ["temperature", "top_p", "previous_response_id", "messages", "reasoning_effort", "max_tokens", "max_completion_tokens", "stream_options"])
      assert.ok(!(key in request), key);
    const [fn] = request.tools as Record<string, unknown>[];
    assert.equal(fn.name, "lookup");
    assert.equal(fn.type, "function");
    assert.equal(fn.strict, false);
    assert.equal(request.tool_choice, "auto");
  }
  const input = requests[1].input as Record<string, unknown>[];
  assert.deepEqual(input.slice(0, 3), requests[0].input);
  assert.deepEqual(input.map((item) => item.role ?? item.type), [
    "user", "assistant", "user", "reasoning", "function_call", "function_call_output",
  ]);
  assert.match(JSON.stringify(input[1]), /earlier/);
  assert.match(JSON.stringify(input[2]), /data:image\/png;base64,YWJj/);
  assert.equal(input[3].encrypted_content, "opaque");
  assert.equal(input[4].call_id, "call_1");
  assert.equal(input[5].call_id, "call_1");
  assert.equal(input[5].output, "found");
});

test("streamed calls ask for usage and record the provider's token counts", async (t) => {
  const requests: Record<string, unknown>[] = [];
  // Like MiniMax: the usage chunk is sent only when stream_options.include_usage is set.
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    requests.push(input);
    const chunks: unknown[] = [
      { id: "test", choices: [{ index: 0, delta: { content: "2" }, finish_reason: null }] },
      { id: "test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ];
    if (input.stream_options?.include_usage)
      chunks.push({ id: "test", choices: [], usage: { prompt_tokens: 205, completion_tokens: 10, total_tokens: 215 } });
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const db = await testDatabase(t);
  const log = createCallLog({ db });
  const model = wrapLanguageModel({
    model: createChatModel({ apiKey: "test-only", baseURL: `http://127.0.0.1:${address.port}/v1`, model: "MiniMax-M4" }),
    middleware: callLogMiddleware({ log, modelId: "m4" }),
  });
  const result = streamText({ model, prompt: "1+1", providerOptions: callLabel("chat"), maxRetries: 0 });
  assert.equal(await result.text, "2");
  assert.deepEqual(requests[0]!.stream_options, { include_usage: true });
  await log.flush();
  const [row] = await db.query<Record<string, unknown>>("SELECT * FROM llm_calls");
  assert.equal(row!.mode, "stream");
  assert.equal(row!.status, "ok");
  assert.equal(row!.input_tokens, 205);
  assert.equal(row!.output_tokens, 10);
});
