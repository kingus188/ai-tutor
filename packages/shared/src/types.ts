import type { ChatMessage } from "./schemas";
import type { QuestionMeta } from "./question-meta";
import type { ReasoningEffort } from "./llm-admin";

export type StoredChatMessage = ChatMessage & {
  position?: number;
  meta?: QuestionMeta;
};

export interface ConversationSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  needsAttention: boolean;
  revision: number;
}

export interface ConversationDetail extends ConversationSummary {
  messages: StoredChatMessage[];
  execution?: {
    id: string;
    conversationId: string;
    status: string;
    answer: string;
    errorCode: string | null;
    updatedAt: string;
  };
}

// 可选的题目识别接口；普通聊天可以直接提交文字或图片。
export interface RecognizeProblemResponse {
  subject: string;
  question: string;
}

export interface SolveProblemResponse {
  answer: string;
  steps: string;
  points: string;
}

// 对话直接返回完整解答，响应默认是 text/plain 流。
// 请求带 reasoning: true 时改为 NDJSON，每行一个事件；思考过程只用于展示，不要放进后续对话历史
export type TutoringStreamEvent =
  | { type: "reasoning"; text: string }
  | { type: "text"; text: string }
  | { type: "error"; code: string; message: string };

// GET /api/v1/models：可以在请求里用 model 指定的模型，按优先级排列，第一个是默认模型
export interface TutoringModelsResponse {
  models: { id: string; label: string }[];
  // 至少一个已启用的答疑模型支持的思考强度
  reasoningEfforts: ReasoningEffort[];
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    /** Seconds to wait before an automatic retry; mirrors the Retry-After header. */
    retryAfterSeconds?: number;
    /** STUDENT_TURN_ACTIVE: the same owner's turn that still holds its slot. */
    activeTurn?: { conversationId?: string; executionId?: string };
  };
}
