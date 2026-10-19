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

// 对话直接返回完整解答，响应是 text/plain 流。

export interface ApiErrorBody {
  error: { code: string; message: string };
}
