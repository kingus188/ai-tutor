"use client";

import type { ChatMessage, SolveProblemResponse } from "@ai-tutor/shared";
import { useRef, useState } from "react";
import { type ProblemInput, solveProblem, streamTutoringChat } from "@/shared/api/client";
import { type Entry, toChatMessages } from "./entries";

// 对联合类型的每个成员分别去掉 id
type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
type NewEntry = WithoutId<Entry>;

interface Conversation {
  entries: Entry[];
  problem: SolveProblemResponse | null;
  busy: boolean;
  error: string;
  // 提交一道新题。识别失败时，老师会在对话里说明原因
  askProblem: (input: ProblemInput) => Promise<void>;
  // 针对当前题目回复老师。返回是否成功
  reply: (message: ChatMessage) => Promise<boolean>;
  // 放弃正在识别的题目（复杂图形题可能要一两分钟）
  cancelSolving: () => void;
  reset: () => void;
}

const CANCELLED_NOTICE = "已取消。可以重新拍一张更清楚的照片，或者直接打字输入题目。";

// ponytail: 对话只存在内存里，刷新即丢失。做账号和错题本时改为服务端保存会话。
export function useConversation(): Conversation {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nextId = useRef(0);
  const solveAbort = useRef<AbortController | null>(null);

  const problemEntry = entries.find((e) => e.kind === "problem");
  const problem = problemEntry?.kind === "problem" ? problemEntry.problem : null;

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

  // 流式接收老师回复，写进 pending 的那条消息里
  async function streamInto(id: number, token: string, messages: ChatMessage[]) {
    let text = "";
    for await (const chunk of streamTutoringChat({ token, messages })) {
      text += chunk;
      replace(id, { kind: "assistant", text, pending: true });
    }
    replace(id, { kind: "assistant", text });
  }

  async function askProblem(input: ProblemInput): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError("");
    const [, pendingId] = append(
      "image" in input ? { kind: "user", text: "", image: input.image } : { kind: "user", text: input.text },
      { kind: "assistant", text: "", pending: true },
    );

    const abort = new AbortController();
    solveAbort.current = abort;
    let solved: SolveProblemResponse;
    try {
      solved = await solveProblem(input, abort.signal);
    } catch (err) {
      let message = CANCELLED_NOTICE;
      if (!abort.signal.aborted) message = err instanceof Error ? err.message : "没能识别出题目，请重试";
      replace(pendingId, { kind: "notice", text: message });
      setBusy(false);
      return;
    } finally {
      solveAbort.current = null;
    }

    replace(pendingId, { kind: "problem", problem: solved });
    const [replyId] = append({ kind: "assistant", text: "", pending: true });
    try {
      await streamInto(replyId, solved.token, toChatMessages([]));
    } catch (err) {
      replace(replyId, { kind: "notice", text: err instanceof Error ? err.message : "老师暂时没有回应，请发一条消息重试" });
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
      { kind: "assistant", text: "", pending: true },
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
