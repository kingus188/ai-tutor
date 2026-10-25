// 管理后台的模型运行数据。只有调用元数据，不含题目、图片和回答。
export type LlmOperation =
  | "chat"
  | "recognize"
  | "solve"
  | "mistake-analysis"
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
  quota: { day: string; used: number; limit: number };
  models: LlmModelStats[];
  operations: LlmOperationStats[];
  recent: LlmCall[];
}
