// 识别和解题分两步：先尽快把题目显示给学生，解题较慢，在后面进行
export interface RecognizeProblemResponse {
  subject: string;
  question: string;
}

export interface SolveProblemResponse {
  // 加密后的标准解答，后续对话原样带回。客户端无法解密，也不应该解析它
  token: string;
}

// 引导对话的响应是 text/plain 流，逐段返回老师的回复文字

export interface ApiErrorBody {
  error: { code: string; message: string };
}
