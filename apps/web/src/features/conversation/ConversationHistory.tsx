"use client";

import type { ConversationSummary } from "@ai-tutor/shared";
import { useEffect, useState } from "react";
import { AuthApiError } from "@/features/auth/api";
import { conversationApi } from "@/shared/api/client";

interface ConversationHistoryProps {
  selectedId: string | null;
  busy: boolean;
  onSelect: (id: string) => Promise<void>;
  onSessionExpired: () => void;
}

export function ConversationHistory({ selectedId, busy, onSelect, onSessionExpired }: ConversationHistoryProps) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    conversationApi.list(controller.signal).then((saved) => {
      if (!controller.signal.aborted) setConversations(saved);
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return;
      if (failure instanceof AuthApiError && failure.status === 401) onSessionExpired();
      else setError(failure instanceof Error ? failure.message : "历史对话读取失败，请重试");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  return <section className="conversation-history" aria-labelledby="history-title" aria-busy={loading || busy}>
    <h2 id="history-title">历史对话</h2>
    <p className="history-hint">对话已保存到账户，选择一条继续学习。</p>
    {loading && <p role="status">正在读取历史对话…</p>}
    {error && <div role="alert"><p className="error">{error}</p><button className="text-button" onClick={() => setAttempt((value) => value + 1)}>重新读取</button></div>}
    {!loading && !error && (conversations.length ? <ul className="history-list">
      {conversations.map((conversation) => <li key={conversation.id}>
        <button className="history-item" disabled={busy} aria-current={selectedId === conversation.id ? "true" : undefined} onClick={() => { void onSelect(conversation.id); }}>
          <strong>{conversation.title}</strong>
          <time dateTime={conversation.updatedAt}>{new Date(conversation.updatedAt).toLocaleString("zh-CN")}</time>
        </button>
      </li>)}
    </ul> : <p>还没有已完成的对话，开始问一道题吧。</p>)}
    {busy && <p role="status">正在打开对话…</p>}
  </section>;
}
