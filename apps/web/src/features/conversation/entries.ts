import type { ChatMessage, RecognizeProblemResponse } from "@ai-tutor/shared";

// 等待中的消息处在哪一步，决定显示什么提示
export type WaitStage = "recognizing" | "solving" | "replying";

// 对话页上显示的每一条内容
export type Entry =
  | { id: number; kind: "user"; text: string; image?: string }
  // 识别出的题目，显示为老师发出的题目卡片。解完题才有 token，之后才能开始引导
  | { id: number; kind: "problem"; problem: RecognizeProblemResponse; token?: string }
  // pending 表示还在等，界面显示对应阶段的等待提示
  | { id: number; kind: "assistant"; text: string; pending?: WaitStage }
  // 老师一侧的提示消息，比如题目没识别出来、已取消
  | { id: number; kind: "notice"; text: string };

// 自动发出的开场消息，只发给后端，界面上不显示
export const START_MESSAGE = "我准备好了，请开始引导我做这道题。";

// 最近一张题目卡片之后的对话，才是发给引导接口的上下文。
// 用最近一张：之前可能有识别后被取消、没解完的题目
export function toChatMessages(entries: Entry[]): ChatMessage[] {
  const problemIndex = entries.findLastIndex((e) => e.kind === "problem");
  const messages: ChatMessage[] = [{ role: "user", content: START_MESSAGE }];
  for (const e of entries.slice(problemIndex + 1)) {
    if (e.kind === "user") messages.push(e.image ? { role: "user", content: e.text, image: e.image } : { role: "user", content: e.text });
    if (e.kind === "assistant" && !e.pending) messages.push({ role: "assistant", content: e.text });
  }
  return messages;
}
