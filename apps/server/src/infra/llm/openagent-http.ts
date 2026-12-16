import { createHash, timingSafeEqual } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { Agent, request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { connect, type TLSSocket } from "node:tls";
import { AppError } from "../../http/errors";

const MAX_REQUEST_BYTES = 4 * 1024 * 1024 + 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

export function openAgentError(code: string, message: string): AppError {
  return new AppError(502, `OPENAGENT_${code}`, message);
}

export function openAgentAborted(): AppError {
  return new AppError(408, "OPENAGENT_ABORTED", "AI 请求已中止");
}

export function safeOpenAgentError(
  error: unknown,
  signal?: AbortSignal,
): AppError {
  if (error instanceof AppError) return error;
  return signal?.aborted
    ? openAgentAborted()
    : openAgentError("NETWORK_ERROR", "无法连接 AI 服务，请稍后再试");
}

// No HTTP request exists until this exact socket has passed certificate validation.
// In particular, a rejected pin cannot expose even the password-login headers.
async function secureSocket(
  url: URL,
  signal: AbortSignal,
  certificateSha256?: string,
): Promise<TLSSocket> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(openAgentAborted());
    const socket = connect({
      host,
      port: Number(url.port || 443),
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: certificateSha256 === undefined,
      ALPNProtocols: ["http/1.1"],
    });
    const abort = () => socket.destroy(openAgentAborted());
    signal.addEventListener("abort", abort, { once: true });
    socket.once("error", (error) => {
      signal.removeEventListener("abort", abort);
      reject(safeOpenAgentError(error, signal));
    });
    socket.once("secureConnect", () => {
      if (certificateSha256 !== undefined) {
        const raw = socket.getPeerCertificate().raw;
        const expected = Buffer.from(certificateSha256, "hex");
        if (
          !raw ||
          !timingSafeEqual(createHash("sha256").update(raw).digest(), expected)
        ) {
          socket.destroy(
            openAgentError(
              "CERTIFICATE_MISMATCH",
              "AI 服务证书与受信任证书不一致",
            ),
          );
          return;
        }
      }
      signal.removeEventListener("abort", abort);
      if (signal.aborted) {
        socket.destroy();
        reject(openAgentAborted());
      } else {
        resolve(socket);
      }
    });
  });
}

export interface OpenAgentHttpResponse {
  response: IncomingMessage;
  close(): void;
}

export async function openAgentHttp(options: {
  url: URL;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: readonly Uint8Array[];
  signal: AbortSignal;
  certificateSha256?: string;
}): Promise<OpenAgentHttpResponse> {
  const { url, signal } = options;
  const size =
    options.body?.reduce((sum, part) => sum + part.byteLength, 0) ?? 0;
  if (size > MAX_REQUEST_BYTES) {
    throw openAgentError("REQUEST_TOO_LARGE", "AI 请求内容过大");
  }
  let agent: Agent | undefined;
  let socket: TLSSocket | undefined;
  try {
    if (url.protocol === "https:") {
      socket = await secureSocket(url, signal, options.certificateSha256);
      agent = new Agent({ keepAlive: false, maxCachedSessions: 0 });
      const verifiedSocket = socket;
      agent.createConnection = () => verifiedSocket;
    }
    if (signal.aborted) throw openAgentAborted();
    return await new Promise<OpenAgentHttpResponse>((resolve, reject) => {
      const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
        url,
        {
          method: options.method,
          agent: agent ?? false,
          signal,
          maxHeaderSize: 16 * 1024,
          headers: {
            ...options.headers,
            ...(options.body ? { "Content-Length": String(size) } : {}),
          },
        },
      );
      request.once("error", (error) =>
        reject(safeOpenAgentError(error, signal)),
      );
      request.once("response", (response) =>
        resolve({
          response,
          close: () => {
            response.destroy();
            request.destroy();
            agent?.destroy();
          },
        }),
      );
      for (const part of options.body ?? []) request.write(part);
      request.end();
    });
  } catch (error) {
    socket?.destroy();
    agent?.destroy();
    throw safeOpenAgentError(error, signal);
  }
}

export async function readOpenAgentBody(
  response: IncomingMessage,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    const bytes = chunk as Buffer;
    size += bytes.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      throw openAgentError("RESPONSE_TOO_LARGE", "AI 服务返回的内容过大");
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}
