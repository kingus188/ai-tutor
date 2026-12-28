// 管理后台的模型运行数据。只有调用元数据，不含题目、图片和回答。
export type LlmOperation =
  | "question"
  | "title"
  | "chat"
  | "memory"
  | "recognize"
  | "worksheet"
  | "solve"
  | "admin-test";

export type LlmCallStatus = "ok" | "error" | "cancelled";

export interface LlmCall {
  at: string;
  operation: string;
  modelId: string;
  model: string;
  mode: "generate" | "stream";
  status: LlmCallStatus;
  // 简短错误分类，例如 http_429、timeout；不含服务商原始报错
  error: string;
  // 同一次请求里第几个尝试的模型，1 表示首选模型
  attempt: number;
  firstOutputMs: number | null;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface LlmModelStats {
  modelId: string;
  model: string;
  calls: number;
  ok: number;
  errors: number;
  cancelled: number;
  // attempt > 1 的调用次数，即首选模型失败后由它兜底的次数
  fallbacks: number;
  firstOutputP50Ms: number | null;
  firstOutputP90Ms: number | null;
  durationP50Ms: number | null;
  durationP90Ms: number | null;
  inputTokens: number;
  outputTokens: number;
}

export interface LlmOperationStats {
  operation: string;
  calls: number;
  errors: number;
}

export interface LlmUsageStats {
  hours: number;
  since: string;
  retentionDays: number;
  models: LlmModelStats[];
  operations: LlmOperationStats[];
  recent: LlmCall[];
}

// 模型路由设置：order 为优先级，第一个已启用的是默认模型，其余依次兜底
export type FeatureRoutes = Partial<Record<"chat" | "worksheet", string[]>>;

export const taskOperations = [
  "chat",
  "memory",
  "title",
  "recognize",
  "solve",
  "worksheet",
] as const;
export type TaskOperation = (typeof taskOperations)[number];
export const reasoningEfforts = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ReasoningEffort = (typeof reasoningEfforts)[number];

// 单轮特殊回答：deep 为深度思考，review 为复核上一条回答。普通提问不带这个字段。
export const answerModes = ["deep", "review"] as const;
export type AnswerMode = (typeof answerModes)[number];
export interface TaskCandidate {
  id: string;
  reasoningEffort: ReasoningEffort;
}
export type TaskRoutes = Partial<Record<TaskOperation, TaskCandidate[]>>;

export interface SaveLlmModelSettings {
  routes?: FeatureRoutes;
  taskRoutes?: TaskRoutes;
  order: string[];
  disabled: string[];
  // 流式对话等待首字超过这么多秒就切换下一个模型；0 表示只在出错时切换
  fallbackAfterSeconds: number;
}

export interface LlmModelSettings extends SaveLlmModelSettings {
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface LlmModelSettingsAudit {
  at: string;
  actor: string;
  before: SaveLlmModelSettings;
  after: SaveLlmModelSettings;
}

// 来自环境变量的模型；不含 API Key，只告诉管理员用的是哪个环境变量
export interface LlmModelProfile {
  id: string;
  label: string;
  model: string;
  baseURL: string;
  apiKeyEnv: string;
  supportedReasoningEfforts?: ReasoningEffort[];
}

export interface LlmModelsView {
  profiles: LlmModelProfile[];
  settings: LlmModelSettings;
  audit: LlmModelSettingsAudit[];
  maxFallbackAfterSeconds: number;
}

export interface LlmModelTestResult {
  ok: boolean;
  error: string;
  firstOutputMs: number | null;
  durationMs: number;
  // 截断后的回答片段，只返回给发起测试的管理员，不落库
  reply: string;
}
