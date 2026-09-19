import {
  API_PREFIX,
  type ApiErrorBody,
  type SolveProblemResponse,
  type TutoringChatRequest,
} from "@ai-tutor/shared";

async function errorMessage(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as ApiErrorBody | null;
  // 没有业务错误体，通常是后端没启动或网关出错
  return body?.error?.message ?? `服务暂时连不上，请稍后再试（${res.status}）`;
}

async function postJson(path: string, body: unknown): Promise<Response> {
  try {
    return await fetch(`${API_PREFIX}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("网络连接失败，请检查网络后重试");
  }
}

// 拍照或打字，二选一
export type ProblemInput = { image: string } | { text: string };

export async function solveProblem(input: ProblemInput): Promise<SolveProblemResponse> {
  const res = await postJson("/problems", input);
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

// 逐段产出老师回复的文字
export async function* streamTutoringChat(request: TutoringChatRequest): AsyncGenerator<string> {
  const res = await postJson("/tutoring/chat", request);
  if (!res.ok || !res.body) throw new Error(await errorMessage(res));

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    yield decoder.decode(value, { stream: true });
  }
}
