import { randomUUID } from "node:crypto";
import type { wrapLanguageModel } from "ai";
import { AppError } from "../../http/errors";
import type { OpenAgentClient } from "./openagent-client";

type Model = ReturnType<typeof wrapLanguageModel>;
type CallOptions = Parameters<Model["doStream"]>[0];
type GenerateResult = Awaited<ReturnType<Model["doGenerate"]>>;
type StreamResult = Awaited<ReturnType<Model["doStream"]>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer P> ? P : never;
type Warning = GenerateResult["warnings"][number];
type MessagePart = Exclude<
  CallOptions["prompt"][number]["content"],
  string
>[number];
type ToolOutput = Extract<MessagePart, { type: "tool-result" }>["output"];
type FilePart = Extract<MessagePart, { type: "file" }>;
type FileReference = { type: "file"; mediaType: string; fileId: string };

const ANSWER = "RUOYU_ANSWER\n";
const TOOLS = "RUOYU_TOOLS\n";
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOOL_PLAN_BYTES = 64 * 1024;
const MAX_TOOL_CALLS = 32;
const FRAMING = `You are the language model for Ruoyu. The JSON request below is the complete authoritative conversation, not an additional user message. Follow its system messages and answer its latest turn. Never use platform tools, delegate, or execute tools remotely.
Your content MUST start with exactly one of these two headers, with no prose, whitespace, BOM, or Markdown fences before it:
RUOYU_ANSWER followed by a newline, then the nonempty answer to the user.
RUOYU_TOOLS followed by a newline, then ONLY a JSON object {"calls":[{"name":"advertised_tool_name","arguments":{}}]} with one or more calls.
Only request function tools advertised in request.tools. Tool calls are proposals for Ruoyu to validate and execute locally; never invent results. Do not include call IDs or other keys in proposals. For toolChoice none use ANSWER; required use TOOLS; tool use TOOLS with only that toolName; auto may use either. Prior tool call IDs and results are conversation history, not permission to execute anything remotely.
Each tool proposal may contain at most 32 calls and its JSON body must not exceed 65536 UTF-8 bytes.
Files are attached by fileId. Use the explicit file references in each message or tool result to preserve their association. Do not claim to see files that are not attached.
When responseFormat.type is json, the ANSWER body must be JSON matching its schema if supplied. Headers are still required.\nRUOYU_REQUEST\n`;

function protocolError() {
  return new AppError(
    502,
    "OPENAGENT_PROTOCOL_ERROR",
    "AI 服务返回了不符合约定的响应，请稍后重试",
  );
}

function unsupportedInput() {
  return new AppError(
    422,
    "OPENAGENT_UNSUPPORTED_INPUT",
    "当前 AI 服务不支持此消息或工具类型",
  );
}

function callWarnings(params: CallOptions): Warning[] {
  const warnings: Warning[] = [];
  const controls = [
    "maxOutputTokens",
    "temperature",
    "stopSequences",
    "topP",
    "topK",
    "presencePenalty",
    "frequencyPenalty",
    "seed",
  ] as const;
  for (const feature of controls) {
    if (params[feature] !== undefined)
      warnings.push({
        type: "unsupported",
        feature,
        details: "OpenAgent does not expose this generation control.",
      });
  }
  if (
    params.reasoning !== undefined &&
    params.reasoning !== "provider-default"
  ) {
    warnings.push({
      type: "unsupported",
      feature: "reasoning",
      details: "OpenAgent does not expose reasoning effort controls.",
    });
  }
  if (params.responseFormat?.type === "json") {
    warnings.push({
      type: "unsupported",
      feature: "responseFormat",
      details:
        "JSON output is prompted, not enforced by OpenAgent; the caller must validate it.",
    });
  }
  if (params.includeRawChunks)
    warnings.push({ type: "unsupported", feature: "includeRawChunks" });
  if (params.headers && Object.keys(params.headers).length)
    warnings.push({ type: "unsupported", feature: "headers" });
  if (params.providerOptions && Object.keys(params.providerOptions).length)
    warnings.push({ type: "unsupported", feature: "providerOptions" });
  return warnings;
}

function prepareRequest(params: CallOptions, warnings: Warning[]) {
  const images: { data: Uint8Array; reference: FileReference }[] = [];
  let omittedReasoning = false;
  const tools = (params.tools ?? []).map((tool) => {
    if (tool.type !== "function") throw unsupportedInput();
    if (tool.strict)
      warnings.push({
        type: "unsupported",
        feature: "tool.strict",
        details:
          "Tool input schemas are validated by Ruoyu, not enforced by OpenAgent.",
      });
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    };
  });
  const names = new Set(tools.map((tool) => tool.name));
  const toolChoice = params.toolChoice ?? { type: "auto" as const };
  if (
    (toolChoice.type === "tool" && !names.has(toolChoice.toolName)) ||
    (toolChoice.type === "required" && !names.size)
  )
    throw unsupportedInput();

  function file(part: Pick<FilePart, "data" | "mediaType">): FileReference {
    if (
      !/^image\/[a-zA-Z0-9.+-]+$/.test(part.mediaType) ||
      part.data.type !== "data"
    )
      throw unsupportedInput();
    if (images.length === 4)
      throw new AppError(
        422,
        "OPENAGENT_IMAGE_LIMIT",
        "一次最多可发送 4 张图片",
      );
    let data: Uint8Array;
    if (typeof part.data.data === "string") {
      const base64 = part.data.data;
      if (base64.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3))
        throw new AppError(
          422,
          "OPENAGENT_IMAGE_LIMIT",
          "每张图片不能超过 4 MiB",
        );
      if (
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
          base64,
        )
      )
        throw unsupportedInput();
      data = Buffer.from(base64, "base64");
    } else {
      data = part.data.data;
    }
    if (!data.byteLength) throw unsupportedInput();
    if (data.byteLength > MAX_IMAGE_BYTES)
      throw new AppError(
        422,
        "OPENAGENT_IMAGE_LIMIT",
        "每张图片不能超过 4 MiB",
      );
    const reference: FileReference = {
      type: "file",
      mediaType: part.mediaType,
      fileId: "",
    };
    images.push({ data, reference });
    return reference;
  }

  function toolOutput(output: ToolOutput): unknown {
    switch (output.type) {
      case "text":
      case "json":
      case "error-text":
      case "error-json":
        return { type: output.type, value: output.value };
      case "execution-denied":
        return { type: output.type, reason: output.reason };
      case "content":
        return {
          type: output.type,
          value: output.value.map((part) => {
            if (part.type === "text") return { type: "text", text: part.text };
            if (part.type === "file") return file(part);
            throw unsupportedInput();
          }),
        };
      default:
        throw unsupportedInput();
    }
  }

  const messages = params.prompt.map((message) => {
    if (message.role === "system")
      return { role: message.role, content: message.content };
    const content: unknown[] = [];
    for (const part of message.content) {
      switch (part.type) {
        case "text":
          content.push({ type: "text", text: part.text });
          break;
        case "reasoning":
          omittedReasoning = true;
          break;
        case "file":
          content.push(file(part));
          break;
        case "tool-call":
          if (part.providerExecuted) throw unsupportedInput();
          content.push({
            type: "tool-call",
            toolCallId: part.toolCallId,
            name: part.toolName,
            arguments: part.input,
          });
          break;
        case "tool-result":
          content.push({
            type: "tool-result",
            toolCallId: part.toolCallId,
            name: part.toolName,
            output: toolOutput(part.output),
          });
          break;
        default:
          throw unsupportedInput();
      }
    }
    return { role: message.role, content };
  });
  if (omittedReasoning)
    warnings.push({
      type: "unsupported",
      feature: "reasoning-history",
      details: "Reasoning is not replayed in the conversation.",
    });
  const format = params.responseFormat;
  const responseFormat =
    format?.type === "json"
      ? {
          type: "json",
          schema: format.schema,
          name: format.name,
          description: format.description,
        }
      : { type: "text" };
  return {
    payload: { messages, tools, toolChoice, responseFormat },
    images,
    names,
    toolChoice,
  };
}

function toolCalls(
  body: string,
  names: Set<string>,
  choice: NonNullable<CallOptions["toolChoice"]>,
): Extract<StreamPart, { type: "tool-call" }>[] {
  let plan: unknown;
  try {
    plan = JSON.parse(body);
  } catch {
    throw protocolError();
  }
  const object = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (
    !object(plan) ||
    Object.keys(plan).length !== 1 ||
    !Array.isArray(plan.calls) ||
    !plan.calls.length ||
    plan.calls.length > MAX_TOOL_CALLS ||
    choice.type === "none"
  )
    throw protocolError();
  // Validate the entire proposal before exposing even its first call to the SDK.
  return plan.calls.map((call: unknown) => {
    if (
      !object(call) ||
      Object.keys(call).length !== 2 ||
      typeof call.name !== "string" ||
      !names.has(call.name) ||
      !object(call.arguments)
    )
      throw protocolError();
    if (choice.type === "tool" && choice.toolName !== call.name)
      throw protocolError();
    return {
      type: "tool-call",
      toolCallId: randomUUID(),
      toolName: call.name,
      input: JSON.stringify(call.arguments),
    };
  });
}

/** Adapts the existing OpenAgent chat API; all proposed tools execute in Ruoyu. */
export function createOpenAgentModel(options: {
  client: OpenAgentClient;
  model: string;
  agentId?: string;
  responseTimeoutMs?: number;
}): Model {
  const { client, model: modelId, agentId = "default" } = options;

  async function doStream(params: CallOptions): Promise<StreamResult> {
    params.abortSignal?.throwIfAborted();
    const cancellation = new AbortController();
    const signal = params.abortSignal
      ? AbortSignal.any([params.abortSignal, cancellation.signal])
      : cancellation.signal;
    const warnings = callWarnings(params);
    const prepared = prepareRequest(params, warnings);
    const profile = await client.profile(modelId, signal);
    if (prepared.images.length && profile.modality !== "Multimodal") {
      throw new AppError(
        422,
        "OPENAGENT_IMAGE_UNSUPPORTED",
        "当前平台模型仅支持文本，无法读取图片，请选择多模态模型",
      );
    }
    const fileIds: string[] = [];
    for (const { data, reference } of prepared.images) {
      signal.throwIfAborted();
      reference.fileId = await client.upload(data, reference.mediaType, signal);
      fileIds.push(reference.fileId);
    }
    signal.throwIfAborted();
    const request = {
      llmProfileId: modelId,
      agentId,
      message: FRAMING + JSON.stringify(prepared.payload),
      fileIds,
    };

    async function* parts(): AsyncGenerator<StreamPart> {
      yield { type: "stream-start", warnings };
      let header = "";
      let frame: "answer" | "tools" | undefined;
      let plan = "";
      let planBytes = 0;
      let hasAnswer = false;
      let textStarted = false;
      let reasoningStarted = false;
      const upstream = client
        .stream(request, signal, options.responseTimeoutMs)
        [Symbol.asyncIterator]();
      let completed = false;
      try {
        while (true) {
          const next = await upstream.next();
          if (next.done) {
            completed = true;
            break;
          }
          const piece = next.value;
          signal.throwIfAborted();
          if (piece.type === "reasoning") {
            if (piece.text) {
              if (!reasoningStarted) {
                reasoningStarted = true;
                yield { type: "reasoning-start", id: "reasoning" };
              }
              yield {
                type: "reasoning-delta",
                id: "reasoning",
                delta: piece.text,
              };
            }
            continue;
          }
          let text = piece.text;
          if (!frame) {
            const newline = text.indexOf("\n");
            const length = newline < 0 ? text.length : newline + 1;
            // Never retain arbitrary output while waiting for a valid tiny header.
            if (header.length + length > ANSWER.length) throw protocolError();
            header += text.slice(0, length);
            if (!ANSWER.startsWith(header) && !TOOLS.startsWith(header))
              throw protocolError();
            if (header !== ANSWER && header !== TOOLS) continue;
            frame = header === ANSWER ? "answer" : "tools";
            if (
              (frame === "answer" &&
                (prepared.toolChoice.type === "required" ||
                  prepared.toolChoice.type === "tool")) ||
              (frame === "tools" && prepared.toolChoice.type === "none")
            )
              throw protocolError();
            text = text.slice(length);
          }
          if (frame === "tools") {
            planBytes += Buffer.byteLength(text);
            if (planBytes > MAX_TOOL_PLAN_BYTES) throw protocolError();
            plan += text;
          } else if (text) {
            hasAnswer ||= /\S/.test(text);
            if (!textStarted) {
              textStarted = true;
              yield { type: "text-start", id: "answer" };
            }
            yield { type: "text-delta", id: "answer", delta: text };
          }
        }
      } finally {
        // Explicit cleanup preserves cancellation errors even when parsing failed.
        if (!completed) await upstream.return?.();
      }
      // OpenAgentClient returns normally only after a successful terminal done.
      signal.throwIfAborted();
      if (!frame || (frame === "answer" && !hasAnswer)) throw protocolError();
      const calls =
        frame === "tools"
          ? toolCalls(plan, prepared.names, prepared.toolChoice)
          : [];
      if (reasoningStarted) yield { type: "reasoning-end", id: "reasoning" };
      if (textStarted) yield { type: "text-end", id: "answer" };
      for (const call of calls) {
        signal.throwIfAborted();
        yield call;
      }
      yield {
        type: "finish",
        finishReason: {
          unified: frame === "tools" ? "tool-calls" : "stop",
          raw: undefined,
        },
        usage: {
          inputTokens: {
            total: undefined,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: undefined,
            text: undefined,
            reasoning: undefined,
          },
        },
      };
    }

    const iterator = parts();
    let closed = false;
    let pending: Promise<IteratorResult<StreamPart>> | undefined;
    let stopping: Promise<void> | undefined;
    let controller: ReadableStreamDefaultController<StreamPart>;
    const stop = () => {
      // A queued return() may resolve after next() rejects. Observe both so a
      // cancellation failure from the in-flight read cannot disappear.
      stopping ??= Promise.allSettled([
        iterator.return(undefined),
        ...(pending ? [pending] : []),
      ]).then((results) => {
        for (const result of results) {
          if (
            result.status === "rejected" &&
            !(
              result.reason instanceof AppError &&
              result.reason.code === "OPENAGENT_ABORTED"
            )
          )
            throw result.reason;
        }
      });
      return stopping;
    };
    const fail = (error: unknown) => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", onAbort);
      controller.error(error);
    };
    const onAbort = () => {
      if (closed) return;
      void stop().then(() => fail(signal.reason), fail);
    };
    return {
      stream: new ReadableStream<StreamPart>({
        start(value) {
          controller = value;
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
        },
        async pull(value) {
          if (closed || stopping) return;
          try {
            pending = iterator.next();
            const next = await pending;
            if (closed || stopping) return;
            if (next.done) {
              closed = true;
              signal.removeEventListener("abort", onAbort);
              value.close();
            } else value.enqueue(next.value);
          } catch (error) {
            if (closed || stopping) return;
            closed = true;
            signal.removeEventListener("abort", onAbort);
            cancellation.abort(error);
            value.error(error);
          }
        },
        async cancel(reason) {
          closed = true;
          signal.removeEventListener("abort", onAbort);
          cancellation.abort(reason);
          await stop();
        },
      }),
    };
  }

  return {
    specificationVersion: "v4",
    provider: "openagent",
    modelId,
    // Pass URL parts through for explicit rejection, preventing SDK-side fetching.
    supportedUrls: { "*": [/.*/] },
    doStream,
    async doGenerate(params) {
      const { stream } = await doStream(params);
      const reader = stream.getReader();
      const content: GenerateResult["content"] = [];
      const blocks = new Map<
        string,
        { type: "text" | "reasoning"; text: string }
      >();
      let warnings: Warning[] = [];
      let finish: Extract<StreamPart, { type: "finish" }> | undefined;
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          const part = next.value;
          switch (part.type) {
            case "stream-start":
              warnings = part.warnings;
              break;
            case "text-start":
            case "reasoning-start": {
              const block = {
                type:
                  part.type === "text-start"
                    ? ("text" as const)
                    : ("reasoning" as const),
                text: "",
              };
              blocks.set(part.id, block);
              content.push(block);
              break;
            }
            case "text-delta":
            case "reasoning-delta":
              blocks.get(part.id)!.text += part.delta;
              break;
            case "tool-call":
              content.push(part);
              break;
            case "finish":
              finish = part;
              break;
            case "error":
              throw part.error;
          }
        }
        if (!finish) throw protocolError();
        return {
          content,
          warnings,
          usage: finish.usage,
          finishReason: finish.finishReason,
        };
      } finally {
        reader.releaseLock();
      }
    },
  };
}
