import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { generateText, streamText, wrapLanguageModel } from "ai";
import { createChatModel } from "../src/infra/llm/ai-sdk";
import { callLabel, callLogMiddleware, createCallLog } from "../src/infra/llm/call-log";
import { testDatabase } from "./support/database";

test("output token caps use the model's supported wire field for generation and streaming", async () => {
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    requests.push(input);
    if (input.stream) {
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
    for (const [name, field] of [
      ["gpt-5.6-sol", "max_completion_tokens"],
      ["gpt-6-astra", "max_completion_tokens"],
      ["gpt-6", "max_completion_tokens"],
      ["gpt-9.1-mini", "max_completion_tokens"],
      ["o3-mini", "max_completion_tokens"],
      ["MiniMax-M4", "max_completion_tokens"],
      ["gpt-4o", "max_tokens"],
      // 边界：只匹配 gpt-5 到 gpt-9 后紧跟 . 或 - 或结尾的名字
      ["gpt-10", "max_tokens"],
      ["gpt-55", "max_tokens"],
      ["qwen3-vl-plus", "max_tokens"],
    ] as const) {
      const model = createChatModel({
        apiKey: "test-only",
        baseURL: `http://127.0.0.1:${address.port}/v1`,
        model: name,
        requestOverrides: { max_tokens: 32768, max_completion_tokens: 65536, reasoning_effort: "low" },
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
        assert.equal(sent.reasoning_effort, name === "MiniMax-M4" ? "xhigh" : "low");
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
