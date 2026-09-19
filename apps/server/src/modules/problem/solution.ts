// 一道题的标准解答。只在服务端解密使用，永远不以明文返回给客户端。
export interface Solution {
  subject: string;
  question: string;
  answer: string;
  steps: string;
  points: string;
}
