import {
  API_PREFIX,
  type ApiErrorBody,
  type ConversationDetail,
  type ConversationSummary,
  type RecognizeProblemResponse,
  type SolveProblemRequest,
  type SolveProblemResponse,
  type TutoringChatRequest,
  type TutoringStreamEvent,
} from "@ai-tutor/shared";

import { AuthApiError, request } from "@/features/auth/api";

async function responseError(res: Response): Promise<AuthApiError> {
  const body = (await res.json().catch(() => null)) as ApiErrorBody | null;
  return new AuthApiError(
    body?.error?.message ?? `服务暂时连不上，请稍后再试（${res.status}）`,
    res.status,
    body?.error?.code ?? "REQUEST_FAILED",
  );
}

const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

async function postJson(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  try {
    return await fetch(`${BASE}${API_PREFIX}${path}`, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Requested-With": "ai-tutor" },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    // 主动取消时原样抛出，调用方据此区分“取消”和“网络故障”
    if (signal?.aborted) throw err;
    throw new Error("网络连接失败，请检查网络后重试");
  }
}

// 拍照或打字，二选一
export type ProblemInput = { image: string } | { text: string };

// 第一步：识别题目，较快
export async function recognizeProblem(input: ProblemInput, signal?: AbortSignal): Promise<RecognizeProblemResponse> {
  const res = await postJson("/problems/recognize", input, signal);
  if (!res.ok) throw await responseError(res);
  return res.json();
}

// 结构化解题接口，直接返回答案、步骤和知识点。
export async function solveProblem(request: SolveProblemRequest, signal?: AbortSignal): Promise<SolveProblemResponse> {
  const res = await postJson("/problems/solve", request, signal);
  if (!res.ok) throw await responseError(res);
  return res.json();
}

type ReplyPiece = Exclude<TutoringStreamEvent, { type: "error" }>;

function parseEvent(line: string): ReplyPiece {
  const event = JSON.parse(line) as TutoringStreamEvent;
  if (event.type === "error") throw new Error(event.message);
  return event;
}

export const conversationApi = {
  list: (signal?: AbortSignal) => request<ConversationSummary[]>("/tutoring/conversations", "GET", undefined, signal),
  get: (id: string, signal?: AbortSignal) => request<ConversationDetail>(`/tutoring/conversations/${encodeURIComponent(id)}`, "GET", undefined, signal),
};

// 逐段产出老师回复：上游模型开了思考时先有 reasoning 片段，再有正文 text 片段
export async function* streamTutoringChat(request: TutoringChatRequest, signal?: AbortSignal, onConversation?: (id: string) => void): AsyncGenerator<ReplyPiece> {
  const res = await postJson("/tutoring/chat", { ...request, reasoning: true }, signal);
  if (!res.ok) throw await responseError(res);
  if (!res.body) throw new Error("老师回复未完整送达，请重试");
  const conversationId = res.headers.get("X-Conversation-Id");
  if (!conversationId) {
    await res.body.cancel();
    throw new Error("对话保存服务未就绪，请刷新后重试");
  }
  onConversation?.(conversationId);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let completed = false;
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) if (line) yield parseEvent(line);
    }
    buffer += decoder.decode();
    if (buffer) yield parseEvent(buffer);
    completed = true;
  } finally {
    try { if (!completed) await reader.cancel(); } catch {}
    reader.releaseLock();
  }
}
