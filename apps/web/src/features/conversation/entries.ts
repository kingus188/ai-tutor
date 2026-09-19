import type { ChatMessage, SolveProblemResponse } from "@ai-tutor/shared";

// 对话页上显示的每一条内容
export type Entry =
  | { id: number; kind: "user"; text: string; image?: string }
  // 识别出的题目，显示为 AI 发出的题目卡片
  | { id: number; kind: "problem"; problem: SolveProblemResponse }
  // pending 表示还在等回复，界面显示“思考中”
  | { id: number; kind: "assistant"; text: string; pending?: boolean }
  // 老师一侧的提示消息，比如题目没识别出来
  | { id: number; kind: "notice"; text: string };

// 自动发出的开场消息，只发给后端，界面上不显示
export const START_MESSAGE = "我准备好了，请开始引导我做这道题。";

// 题目卡片之后的对话，才是发给引导接口的上下文
export function toChatMessages(entries: Entry[]): ChatMessage[] {
  const problemIndex = entries.findIndex((e) => e.kind === "problem");
  const messages: ChatMessage[] = [{ role: "user", content: START_MESSAGE }];
  for (const e of entries.slice(problemIndex + 1)) {
    if (e.kind === "user") messages.push(e.image ? { role: "user", content: e.text, image: e.image } : { role: "user", content: e.text });
    if (e.kind === "assistant" && !e.pending) messages.push({ role: "assistant", content: e.text });
  }
  return messages;
}
