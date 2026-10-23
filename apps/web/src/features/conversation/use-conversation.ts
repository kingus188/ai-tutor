"use client";

import type { ChatMessage } from "@ai-tutor/shared";
import { useEffect, useRef, useState } from "react";
import { type ProblemInput, streamTutoringChat } from "@/shared/api/client";
import type { Entry } from "./entries";

type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
type NewEntry = WithoutId<Entry>;

// 界面和已完成的对话历史分开保存，失败或取消的回复不会进入下一次请求。
export function useConversation() {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nextId = useRef(0);
  const history = useRef<ChatMessage[]>([]);
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => { active.current?.abort(); }, []);

  function append(...items: NewEntry[]): number[] {
    const created = items.map((item) => ({ ...item, id: nextId.current++ }) as Entry);
    setEntries((previous) => [...previous, ...created]);
    return created.map((entry) => entry.id);
  }

  function replace(id: number, item: NewEntry) {
    setEntries((previous) => previous.map((entry) => entry.id === id ? { ...item, id } as Entry : entry));
  }

  async function reply(message: ChatMessage): Promise<boolean> {
    if (active.current) return false;
    const operation = new AbortController();
    active.current = operation;
    setBusy(true);
    setError("");
    const [, replyId] = append(
      { kind: "user", text: message.content, ...(message.image ? { image: message.image } : {}) },
      { kind: "assistant", text: "", pending: "replying" },
    );
    let text = "";
    let reasoning = "";
    // 思考过程只展示，不进入后续对话历史
    const shown = () => (reasoning ? { reasoning } : {});
    try {
      for await (const piece of streamTutoringChat({ messages: [...history.current, message] }, operation.signal)) {
        if (active.current !== operation) return false;
        if (piece.type === "reasoning") reasoning += piece.text;
        else if (piece.type === "text") text += piece.text;
        replace(replyId, { kind: "assistant", text, ...shown(), pending: "replying" });
      }
      operation.signal.throwIfAborted();
      if (active.current !== operation) return false;
      // 模型可能只思考没给出正文（比如思考用完了输出额度），不能当成完整回复放进历史
      if (!text.trim()) throw new Error("老师没有给出解答，请重试");
      history.current.push(message, { role: "assistant", content: text });
      replace(replyId, { kind: "assistant", text, ...shown() });
      return true;
    } catch (err) {
      if (active.current === operation) {
        const reason = operation.signal.aborted ? "已停止生成，可以重新提问。" : err instanceof Error ? err.message : "回答失败，请重试";
        replace(replyId, { kind: "notice", text: text ? `${text}\n\n${reason}` : reason });
        if (!operation.signal.aborted) setError(reason);
      }
      return false;
    } finally {
      if (active.current === operation) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  async function askProblem(input: ProblemInput): Promise<void> {
    await reply("image" in input
      ? { role: "user", content: "请解答图片中的题目。", image: input.image }
      : { role: "user", content: input.text });
  }

  function cancelReply() { active.current?.abort(); }

  function reset() {
    active.current?.abort();
    active.current = null;
    history.current = [];
    setEntries([]);
    setError("");
    setBusy(false);
  }

  return { entries, busy, error, askProblem, reply, cancelReply, reset };
}
