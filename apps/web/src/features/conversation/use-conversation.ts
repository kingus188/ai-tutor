"use client";

import type { ChatMessage } from "@ai-tutor/shared";
import { useEffect, useRef, useState } from "react";
import { AuthApiError } from "@/features/auth/api";
import { conversationApi, type ProblemInput, streamTutoringChat } from "@/shared/api/client";
import type { Entry } from "./entries";

type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
type NewEntry = WithoutId<Entry>;

// 已完成的上下文由数据库提供；失败或取消的回复只在当前页面展示。
export function useConversation(onSessionExpired: () => void) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conversationId, setConversationId] = useState<string | null>(null);
  const nextId = useRef(0);
  const currentId = useRef<string | null>(null);
  const hasCompletedRound = useRef(false);
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => { active.current?.abort(); }, []);

  function select(id: string | null) {
    currentId.current = id;
    setConversationId(id);
  }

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
    // 尚无完整轮次时，上一题只是失败草稿；重试从这次题目开始。
    if (!hasCompletedRound.current) setEntries([]);
    const [, replyId] = append(
      { kind: "user", text: message.content, ...(message.image ? { image: message.image } : {}) },
      { kind: "assistant", text: "", pending: "replying" },
    );
    let text = "";
    let reasoning = "";
    const shown = () => (reasoning ? { reasoning } : {});
    try {
      const request = { messages: [message], ...(currentId.current ? { conversationId: currentId.current } : {}) };
      for await (const piece of streamTutoringChat(request, operation.signal, (id) => {
        if (active.current === operation) select(id);
      })) {
        if (active.current !== operation) return false;
        if (piece.type === "reasoning") reasoning += piece.text;
        else if (piece.type === "text") text += piece.text;
        replace(replyId, { kind: "assistant", text, ...shown(), pending: "replying" });
      }
      operation.signal.throwIfAborted();
      if (active.current !== operation) return false;
      if (!text.trim()) throw new Error("老师没有给出解答，请重试");
      hasCompletedRound.current = true;
      replace(replyId, { kind: "assistant", text, ...shown() });
      return true;
    } catch (err) {
      if (active.current === operation) {
        if (!hasCompletedRound.current) select(null);
        if (err instanceof AuthApiError && err.status === 401) {
          onSessionExpired();
          return false;
        }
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

  async function openConversation(id: string): Promise<boolean> {
    if (active.current) return false;
    const operation = new AbortController();
    active.current = operation;
    setBusy(true);
    setError("");
    try {
      const saved = await conversationApi.get(id, operation.signal);
      if (active.current !== operation) return false;
      setEntries(saved.messages.map((message): Entry => message.role === "user"
        ? { id: nextId.current++, kind: "user", text: message.content, ...(message.image ? { image: message.image } : {}) }
        : { id: nextId.current++, kind: "assistant", text: message.content }));
      hasCompletedRound.current = true;
      select(saved.id);
      return true;
    } catch (err) {
      if (active.current === operation && !operation.signal.aborted) {
        if (err instanceof AuthApiError && err.status === 401) onSessionExpired();
        else setError(err instanceof Error ? err.message : "对话读取失败，请重试");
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
    hasCompletedRound.current = false;
    select(null);
    setEntries([]);
    setError("");
    setBusy(false);
  }

  return { entries, busy, error, conversationId, askProblem, reply, openConversation, cancelReply, reset };
}
