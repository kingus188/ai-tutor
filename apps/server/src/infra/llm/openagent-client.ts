import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { AppError } from "../../http/errors";
import {
  openAgentAborted,
  openAgentError,
  openAgentHttp,
  readOpenAgentBody,
  safeOpenAgentError,
  type OpenAgentHttpResponse,
} from "./openagent-http";

export interface OpenAgentConnection {
  baseURL: string;
  username: string;
  password: string;
  certificateSha256?: string;
}

export interface OpenAgentPiece {
  type: "text" | "reasoning";
  text: string;
}

interface StreamRequest {
  llmProfileId: string;
  agentId: string;
  message: string;
  fileIds: string[];
}

const REQUEST_TIMEOUT_MS = 30_000;
const STREAM_TIMEOUT_MS = 180_000;
const CANCEL_TIMEOUT_MS = 3_000;
const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_EVENT_BYTES = 256 * 1024;
const MAX_STREAM_BYTES = 16 * 1024 * 1024;

function jsonObject(bytes: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(bytes);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Never include upstream bodies (which can contain prompts or credentials).
  }
  throw openAgentError("INVALID_RESPONSE", "AI 服务返回了无效的数据");
}

async function* sseEvents(
  response: IncomingMessage,
): AsyncGenerator<{ event: string; data: string }> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let line = "";
  let event = "message";
  let data: string[] = [];
  let eventBytes = 0;
  let totalBytes = 0;
  let skipLF = false;
  for await (const chunk of response.iterator({ destroyOnReturn: false })) {
    const bytes = chunk as Buffer;
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_STREAM_BYTES) {
      throw openAgentError("RESPONSE_TOO_LARGE", "AI 服务返回的内容过大");
    }
    const text = decoder.decode(bytes, { stream: true });
    let start = 0;
    for (let index = 0; index < text.length; index++) {
      const character = text[index];
      if (skipLF) {
        skipLF = false;
        if (character === "\n") {
          start = index + 1;
          continue;
        }
      }
      if (character !== "\r" && character !== "\n") continue;
      line += text.slice(start, index);
      eventBytes += Buffer.byteLength(line) + 1;
      if (eventBytes > MAX_EVENT_BYTES) {
        throw openAgentError("EVENT_TOO_LARGE", "AI 服务返回的单条消息过大");
      }
      if (line === "") {
        if (data.length) yield { event, data: data.join("\n") };
        event = "message";
        data = [];
        eventBytes = 0;
      } else if (!line.startsWith(":")) {
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") event = value;
        if (field === "data") data.push(value);
      }
      line = "";
      start = index + 1;
      skipLF = character === "\r";
    }
    line += text.slice(start);
    if (eventBytes + Buffer.byteLength(line) > MAX_EVENT_BYTES) {
      throw openAgentError("EVENT_TOO_LARGE", "AI 服务返回的单条消息过大");
    }
  }
  decoder.decode();
  // SSE dispatch requires a blank line; an incomplete last event is not a done.
}

export class OpenAgentClient {
  private readonly baseURL: URL;
  private readonly username: string;
  private readonly password: string;
  private readonly certificateSha256?: string;
  private token?: string;
  private login?: Promise<string>;
  private authFailure?: AppError;

  constructor(options: OpenAgentConnection) {
    try {
      this.baseURL = new URL(options.baseURL);
    } catch {
      throw new AppError(500, "OPENAGENT_CONFIGURATION", "AI 服务地址配置无效");
    }
    const url = this.baseURL;
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      (url.protocol === "http:" && !loopback) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/" ||
      !options.username ||
      !options.password ||
      Buffer.byteLength(options.username) +
        Buffer.byteLength(options.password) >
        16 * 1024
    ) {
      throw new AppError(500, "OPENAGENT_CONFIGURATION", "AI 服务连接配置无效");
    }
    if (options.certificateSha256 !== undefined) {
      const pin = options.certificateSha256.replace(/:/g, "").toLowerCase();
      if (url.protocol !== "https:" || !/^[a-f0-9]{64}$/.test(pin)) {
        throw new AppError(
          500,
          "OPENAGENT_CONFIGURATION",
          "AI 服务证书指纹配置无效",
        );
      }
      this.certificateSha256 = pin;
    }
    this.username = options.username;
    this.password = options.password;
  }

  private rejectAuthentication(): AppError {
    this.token = undefined;
    this.authFailure ??= openAgentError(
      "AUTHENTICATION_FAILED",
      "AI 服务认证失败，请联系管理员检查配置",
    );
    return this.authFailure;
  }

  private assertSuccess(response: IncomingMessage): void {
    const status = response.statusCode ?? 0;
    if (status === 401 || status === 403) throw this.rejectAuthentication();
    if (status >= 300 && status < 400) {
      throw openAgentError("REDIRECT_REJECTED", "AI 服务返回了不允许的重定向");
    }
    if (status < 200 || status >= 300) {
      throw openAgentError("HTTP_ERROR", "AI 服务暂时不可用，请稍后再试");
    }
  }

  private async request(
    path: string,
    method: "GET" | "POST",
    signal: AbortSignal,
    token?: string,
    body?: readonly Uint8Array[],
    contentType = "application/json",
  ): Promise<OpenAgentHttpResponse> {
    const result = await openAgentHttp({
      url: new URL(`/api/v1${path}`, this.baseURL),
      method,
      signal,
      certificateSha256: this.certificateSha256,
      body,
      headers: {
        Accept:
          path === "/agent/chat/stream"
            ? "text/event-stream"
            : "application/json",
        ...(token ? { Authorization: token } : {}),
        ...(body ? { "Content-Type": contentType } : {}),
      },
    });
    try {
      this.assertSuccess(result.response);
      return result;
    } catch (error) {
      result.close();
      throw error;
    }
  }

  private async authenticate(): Promise<string> {
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const result = await this.request(
      "/auth/password/token",
      "POST",
      signal,
      undefined,
      [
        Buffer.from(
          JSON.stringify({ username: this.username, password: this.password }),
        ),
      ],
    );
    try {
      const body = jsonObject(
        (await readOpenAgentBody(result.response)).toString("utf8"),
      );
      if (
        typeof body.token_type !== "string" ||
        !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(body.token_type) ||
        typeof body.access_token !== "string" ||
        !/^[\x21-\x7e]{1,16384}$/.test(body.access_token)
      ) {
        throw this.rejectAuthentication();
      }
      if (this.authFailure) throw this.authFailure;
      this.token = `${body.token_type} ${body.access_token}`;
      return this.token;
    } catch (error) {
      throw safeOpenAgentError(error, signal);
    } finally {
      result.close();
    }
  }

  private async authorization(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw openAgentAborted();
    if (this.authFailure) throw this.authFailure;
    if (this.token) return this.token;
    this.login ??= this.authenticate().finally(() => {
      this.login = undefined;
    });
    if (!signal) return this.login;
    const login = this.login;
    // An individual caller may stop waiting without cancelling other callers' login.
    return new Promise<string>((resolve, reject) => {
      const abort = () => reject(openAgentAborted());
      signal.addEventListener("abort", abort, { once: true });
      login
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
      if (signal.aborted) abort();
    });
  }

  async profile(
    id: string,
    signal?: AbortSignal,
  ): Promise<{ id: string; modality: "Text" | "Multimodal" }> {
    if (!id || id.length > 512)
      throw openAgentError("INVALID_REQUEST", "AI 模型标识无效");
    const boundedSignal = AbortSignal.any([
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(signal ? [signal] : []),
    ]);
    const token = await this.authorization(boundedSignal);
    const result = await this.request(
      `/admin/llm/${encodeURIComponent(id)}`,
      "GET",
      boundedSignal,
      token,
    );
    try {
      const body = jsonObject(
        (await readOpenAgentBody(result.response)).toString("utf8"),
      );
      if (
        body.id !== id ||
        (body.modality !== "Text" && body.modality !== "Multimodal")
      ) {
        throw openAgentError("INVALID_RESPONSE", "AI 服务返回了无效的模型信息");
      }
      return { id, modality: body.modality };
    } catch (error) {
      throw safeOpenAgentError(error, boundedSignal);
    } finally {
      result.close();
    }
  }

  async upload(
    data: Uint8Array,
    mediaType: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (
      mediaType.length > 128 ||
      !/^image\/[a-zA-Z0-9][a-zA-Z0-9.+-]*$/.test(mediaType) ||
      !data.byteLength ||
      data.byteLength > MAX_IMAGE_BYTES
    ) {
      throw openAgentError("INVALID_IMAGE", "仅支持不超过 4 MiB 的图片文件");
    }
    const boundedSignal = AbortSignal.any([
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(signal ? [signal] : []),
    ]);
    const token = await this.authorization(boundedSignal);
    const boundary = `ruoyu-${randomUUID()}`;
    const result = await this.request(
      "/agent/files",
      "POST",
      boundedSignal,
      token,
      [
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="image"\r\nContent-Type: ${mediaType}\r\n\r\n`,
        ),
        data,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ],
      `multipart/form-data; boundary=${boundary}`,
    );
    try {
      const body = jsonObject(
        (await readOpenAgentBody(result.response)).toString("utf8"),
      );
      if (
        typeof body.fileId !== "string" ||
        !body.fileId ||
        body.fileId.length > 512
      ) {
        throw openAgentError("INVALID_RESPONSE", "AI 服务返回了无效的图片标识");
      }
      return body.fileId;
    } catch (error) {
      throw safeOpenAgentError(error, boundedSignal);
    } finally {
      result.close();
    }
  }

  stream(
    request: StreamRequest,
    signal?: AbortSignal,
    responseTimeoutMs = STREAM_TIMEOUT_MS,
  ): AsyncIterable<OpenAgentPiece> {
    const returned = new AbortController();
    const boundedSignal = AbortSignal.any([
      returned.signal,
      AbortSignal.timeout(responseTimeoutMs),
      ...(signal ? [signal] : []),
    ]);
    const state: { cancellation?: Promise<AppError | undefined> } = {};
    const iterator = this.runStream(request, boundedSignal, state);
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => iterator.next(),
        return: async () => {
          returned.abort();
          try {
            return await iterator.return(undefined);
          } finally {
            const cancellationError = await state.cancellation;
            if (cancellationError) throw cancellationError;
          }
        },
        throw: async (error: unknown) => {
          returned.abort();
          try {
            return await iterator.throw(error);
          } finally {
            const cancellationError = await state.cancellation;
            if (cancellationError) throw cancellationError;
          }
        },
      }),
    };
  }

  private async *runStream(
    request: StreamRequest,
    signal: AbortSignal,
    state: { cancellation?: Promise<AppError | undefined> },
  ): AsyncGenerator<OpenAgentPiece> {
    if (
      !request.llmProfileId ||
      request.llmProfileId.length > 512 ||
      !request.agentId ||
      request.agentId.length > 512 ||
      Buffer.byteLength(request.message) > MAX_MESSAGE_BYTES ||
      request.fileIds.length > 4 ||
      request.fileIds.some((id) => !id || id.length > 512)
    ) {
      throw openAgentError("INVALID_REQUEST", "AI 请求内容无效或过大");
    }
    const conversationId = randomUUID();
    const body = JSON.stringify({
      message: request.message,
      fileIds: request.fileIds,
      context: {
        agentId: request.agentId,
        llmProfileId: request.llmProfileId,
        conversationId,
      },
    });
    if (Buffer.byteLength(body) > MAX_MESSAGE_BYTES) {
      throw openAgentError("INVALID_REQUEST", "AI 请求内容无效或过大");
    }
    const token = await this.authorization(signal);
    if (signal.aborted) throw openAgentAborted();
    const connection = new AbortController();
    let result: OpenAgentHttpResponse | undefined;
    let completed = false;
    const cancel = (): Promise<AppError | undefined> => {
      if (completed) return Promise.resolve(undefined);
      state.cancellation ??= (async () => {
        const cancelSignal = AbortSignal.timeout(CANCEL_TIMEOUT_MS);
        let response: OpenAgentHttpResponse | undefined;
        try {
          response = await this.request(
            `/agent/conversations/${conversationId}/cancel`,
            "POST",
            cancelSignal,
            token,
          );
          await readOpenAgentBody(response.response);
        } catch {
          return openAgentError(
            "CANCELLATION_FAILED",
            "AI 请求未能确认停止，请联系管理员",
          );
        } finally {
          response?.close();
          connection.abort();
          result?.close();
        }
      })();
      return state.cancellation;
    };
    const onAbort = () => {
      void cancel();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      result = await this.request(
        "/agent/chat/stream",
        "POST",
        connection.signal,
        token,
        [Buffer.from(body)],
      );
      if (
        !/^text\/event-stream(?:\s*;|$)/i.test(
          result.response.headers["content-type"] ?? "",
        )
      ) {
        throw openAgentError("INVALID_RESPONSE", "AI 服务未返回有效的流式响应");
      }
      for await (const item of sseEvents(result.response)) {
        if (signal.aborted) throw openAgentAborted();
        if (item.event === "tool_call" || item.event === "tool_result") {
          throw openAgentError(
            "REMOTE_TOOL_REJECTED",
            "AI 服务意外调用了远程工具",
          );
        }
        if (item.event === "error")
          throw openAgentError("STREAM_ERROR", "AI 服务生成失败，请稍后再试");
        const body = jsonObject(item.data);
        if (
          (item.event === "conversation" || item.event === "done") &&
          body.conversationId !== undefined &&
          body.conversationId !== conversationId
        ) {
          throw openAgentError(
            "CONVERSATION_MISMATCH",
            "AI 服务返回了不匹配的会话",
          );
        }
        if (body.status === "error" || body.error != null) {
          throw openAgentError("STREAM_ERROR", "AI 服务生成失败，请稍后再试");
        }
        if (item.event === "done") {
          if (
            body.done !== true ||
            (body.status !== undefined &&
              body.status !== "success" &&
              body.status !== "completed")
          ) {
            throw openAgentError("INVALID_RESPONSE", "AI 服务未成功完成生成");
          }
          completed = true;
          return;
        }
        if (item.event === "content" || item.event === "reasoning") {
          if (typeof body.content !== "string")
            throw openAgentError(
              "INVALID_RESPONSE",
              "AI 服务返回了无效的生成内容",
            );
          yield {
            type: item.event === "content" ? "text" : "reasoning",
            text: body.content,
          };
        } else if (
          ![
            "conversation",
            "execution_status",
            "runtime",
            "compaction",
            "plan_updated",
          ].includes(item.event)
        ) {
          throw openAgentError(
            "INVALID_RESPONSE",
            "AI 服务返回了未知的流式消息",
          );
        }
      }
      throw openAgentError(
        "INCOMPLETE_STREAM",
        "AI 服务连接提前结束，回答未完成",
      );
    } catch (error) {
      throw safeOpenAgentError(error, signal);
    } finally {
      signal.removeEventListener("abort", onAbort);
      try {
        if (!completed) {
          const cancellationError = await cancel();
          if (cancellationError) throw cancellationError;
        }
      } finally {
        result?.close();
      }
    }
  }
}
