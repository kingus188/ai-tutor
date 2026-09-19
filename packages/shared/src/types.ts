export interface SolveProblemResponse {
  subject: string;
  question: string;
  // 加密后的标准解答，后续对话原样带回。客户端无法解密，也不应该解析它
  token: string;
}

// 引导对话的响应是 text/plain 流，逐段返回老师的回复文字

export interface ApiErrorBody {
  error: { code: string; message: string };
}
