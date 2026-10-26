"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAuthSession } from "@/features/auth/AuthShell";
import { Composer } from "./Composer";
import { ConversationHistory } from "./ConversationHistory";
import { MessageList } from "./MessageList";
import { useConversation } from "./use-conversation";
import { Welcome } from "./Welcome";

export function ConversationPage() {
  const { session, setSession, loading, error, reload } = useAuthSession();
  const expireSession = useCallback(() => setSession(null), [setSession]);

  if (loading || !session) return <div className="app">
    <header className="app-header home-header"><h1 className="home-brand">小智<span>你的 AI 学习助手</span></h1></header>
    <main className="app-body">
      <section className="panel conversation-login">
        {loading ? <p role="status">正在检查登录状态…</p> : <>
          <h2>登录后开始对话</h2>
          <p>文字提问、拍题和追问都需要登录。完成的对话会自动保存到账户，方便下次继续学习。</p>
          {error && <p className="error" role="alert">{error}</p>}
          <Link className="conversation-login-link" href="/account">登录 / 注册</Link>
          <button className="text-button" onClick={() => { void reload(); }}>重新检查登录状态</button>
        </>}
      </section>
    </main>
  </div>;

  return <ConversationWorkspace key={session.user.id} onSessionExpired={expireSession} />;
}

function ConversationWorkspace({ onSessionExpired }: { onSessionExpired: () => void }) {
  const { entries, busy, error, conversationId, askProblem, reply, openConversation, cancelReply, reset } = useConversation(onSessionExpired);
  const [imageError, setImageError] = useState("");
  const [composerKey, setComposerKey] = useState(0);
  const [showHistory, setShowHistory] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const started = entries.length > 0;

  function startOver() {
    reset();
    setImageError("");
    setShowHistory(false);
    setComposerKey((previous) => previous + 1);
  }

  async function selectConversation(id: string) {
    if (await openConversation(id)) {
      setImageError("");
      setShowHistory(false);
      setComposerKey((previous) => previous + 1);
    }
  }

  useEffect(() => {
    if (started && !showHistory) bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [entries, started, showHistory]);

  return (
    <div className="app">
      <header className={`app-header${started || showHistory ? "" : " home-header"}`}>
        {started || showHistory ? <>
          <button className="header-action" disabled={busy} onClick={() => setShowHistory((value) => !value)} aria-expanded={showHistory}>{showHistory ? "返回" : "历史"}</button>
          <h1>小智老师</h1>
          <button className="header-action" onClick={startOver} aria-label="新对话">新题</button>
        </> : <>
          <h1 className="home-brand">小智<span>你的 AI 学习助手</span></h1>
          <div className="home-actions">
            <button className="header-action" disabled={busy} onClick={() => setShowHistory(true)} aria-expanded={showHistory}>历史</button>
            <Link className="account-entry" href="/account" aria-label="我的账户" title="我的账户">
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <circle cx="12" cy="8" r="3.5" />
                <path d="M5 21v-2a7 7 0 0 1 14 0v2" />
              </svg>
            </Link>
          </div>
        </>}
      </header>

      <main className="app-body">
        {showHistory ? <>
          <ConversationHistory selectedId={conversationId} busy={busy} onSelect={selectConversation} onSessionExpired={onSessionExpired} />
          {error && <p className="error" role="alert">{error}</p>}
        </> : started ? <MessageList entries={entries} onCancelReply={cancelReply} /> : <Welcome busy={busy} onAsk={askProblem} onImageError={setImageError} />}
        <div ref={bottomRef} />
      </main>

      {!showHistory && <Composer
        key={composerKey}
        tutoring={started}
        busy={busy}
        error={error || imageError}
        onAsk={(input) => {
          setImageError("");
          void askProblem(input);
        }}
        onReply={reply}
        onNewProblem={startOver}
      />}
    </div>
  );
}
