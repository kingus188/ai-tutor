"use client";

import type { ChatMessage, RecognizeProblemResponse } from "@ai-tutor/shared";
import { useRef, useState } from "react";
import { type ProblemInput, recognizeProblem, solveProblem, streamTutoringChat } from "@/shared/api/client";
import { type Entry, toChatMessages } from "./entries";

// 对联合类型的每个成员分别去掉 id
type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
type NewEntry = WithoutId<Entry>;

// 已经解完、可以开始引导的题目
export type ReadyProblem = RecognizeProblemResponse & { token: string };

interface Conversation {
  entries: Entry[];
  problem: ReadyProblem | null;
  busy: boolean;
  error: string;
  // 提交一道新题：先识别，再解题，然后老师开始引导。出错时老师会在对话里说明原因
  askProblem: (input: ProblemInput) => Promise<void>;
  // 针对当前题目回复老师。返回是否成功
  reply: (message: ChatMessage) => Promise<boolean>;
  // 放弃正在识别或解答的题目（复杂图形题可能要一两分钟）
  cancelSolving: () => void;
  reset: () => void;
}

const CANCELLED_NOTICE = "已取消。可以重新拍一张更清楚的照片，或者直接打字输入题目。";

function userEntry(input: ProblemInput): NewEntry {
  return "image" in input ? { kind: "user", text: "", image: input.image } : { kind: "user", text: input.text };
}

// ponytail: 对话只存在内存里，刷新即丢失。做账号和错题本时改为服务端保存会话。
export function useConversation(): Conversation {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nextId = useRef(0);
  const solveAbort = useRef<AbortController | null>(null);

  // 只有解完题（有 token）才能开始引导；取消或失败的题目卡片不算
  const lastProblem = entries.findLast((e) => e.kind === "problem");
  const problem = lastProblem?.kind === "problem" && lastProblem.token ? { ...lastProblem.problem, token: lastProblem.token } : null;

  function append(...items: NewEntry[]): number[] {
    const created = items.map((item) => ({ ...item, id: nextId.current++ }) as Entry);
    setEntries((prev) => [...prev, ...created]);
    return created.map((e) => e.id);
  }

  function replace(id: number, item: NewEntry) {
    setEntries((prev) => prev.map((e) => (e.id === id ? ({ ...item, id } as Entry) : e)));
  }

  function remove(...ids: number[]) {
    setEntries((prev) => prev.filter((e) => !ids.includes(e.id)));
  }

  // 流式接收老师回复，写进等待中的那条消息里
  async function streamInto(id: number, token: string, messages: ChatMessage[]) {
    let text = "";
    for await (const chunk of streamTutoringChat({ token, messages })) {
      text += chunk;
      replace(id, { kind: "assistant", text, pending: "replying" });
    }
    replace(id, { kind: "assistant", text });
  }

  // 识别 → 显示题目卡片 → 解题。成功返回 token；失败或取消时把等待消息换成说明，返回 null
  async function recognizeAndSolve(input: ProblemInput): Promise<{ token: string; waitingId: number } | null> {
    const abort = new AbortController();
    solveAbort.current = abort;
    const [, cardId] = append(userEntry(input), { kind: "assistant", text: "", pending: "recognizing" });
    let waitingId = cardId;
    try {
      const recognized = await recognizeProblem(input, abort.signal);
      // 题目先显示出来，学生可以一边读题一边等老师解题
      replace(cardId, { kind: "problem", problem: recognized });
      [waitingId] = append({ kind: "assistant", text: "", pending: "solving" });
      const image = "image" in input ? input.image : undefined;
      const { token } = await solveProblem({ ...recognized, image }, abort.signal);
      replace(cardId, { kind: "problem", problem: recognized, token });
      return { token, waitingId };
    } catch (err) {
      let text = CANCELLED_NOTICE;
      if (!abort.signal.aborted) text = err instanceof Error ? err.message : "没能识别出题目，请重试";
      replace(waitingId, { kind: "notice", text });
      return null;
    } finally {
      solveAbort.current = null;
    }
  }

  async function askProblem(input: ProblemInput): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const solved = await recognizeAndSolve(input);
      if (!solved) return;
      // 解题的等待消息直接变成老师的开场白
      replace(solved.waitingId, { kind: "assistant", text: "", pending: "replying" });
      try {
        await streamInto(solved.waitingId, solved.token, toChatMessages([]));
      } catch (err) {
        const text = err instanceof Error ? err.message : "老师暂时没有回应，请发一条消息重试";
        replace(solved.waitingId, { kind: "notice", text });
      }
    } finally {
      setBusy(false);
    }
  }

  async function reply(message: ChatMessage): Promise<boolean> {
    if (busy || !problem) return false;
    setBusy(true);
    setError("");
    const history = toChatMessages(entries);
    const [userId, replyId] = append(
      message.image ? { kind: "user", text: message.content, image: message.image } : { kind: "user", text: message.content },
      { kind: "assistant", text: "", pending: "replying" },
    );
    try {
      await streamInto(replyId, problem.token, [...history, message]);
      return true;
    } catch (err) {
      // 撤回这一轮，学生可以直接重发
      remove(userId, replyId);
      setError(err instanceof Error ? err.message : "发送失败，请重试");
      return false;
    } finally {
      setBusy(false);
    }
  }

  function cancelSolving() {
    solveAbort.current?.abort();
  }

  function reset() {
    setEntries([]);
    setError("");
  }

  return { entries, problem, busy, error, askProblem, reply, cancelSolving, reset };
}
