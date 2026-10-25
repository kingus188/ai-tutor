// 前后端之间的接口契约。以后接入小程序等新客户端时，以这里为准。
// 这个入口只有常量和类型，前端可以放心引用；校验规则在 "@ai-tutor/shared/schemas"。
export * from "./constants";
export type * from "./types";
export type { ChatMessage, RecognizeProblemRequest, SolveProblemRequest, TutoringChatRequest } from "./schemas";
export type * from "./auth";
export type * from "./uploads";
export type * from "./learning";
export { LEARNING_SUBJECTS } from "./learning";
export type * from "./mistakes";
export type * from "./homework";
export type * from "./vocabulary";
export type * from "./llm-admin";
