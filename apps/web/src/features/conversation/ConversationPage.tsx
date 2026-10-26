"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatMessage } from "@ai-tutor/shared";
import { useAuthSession } from "@/features/auth/AuthShell";
import type { ProblemInput } from "@/shared/api/client";
import { Composer, COMPOSER_INPUT_ID } from "./Composer";
import { ConversationHistory } from "./ConversationHistory";
import { ConversationIcon } from "./ConversationIcon";
import type { FollowUpContext } from "./lesson-markdown";
import { MessageList } from "./MessageList";
import { ProblemViewer, type ProblemEntry } from "./ProblemViewer";
import { useConversation } from "./use-conversation";
import { Welcome } from "./Welcome";
import "./conversation.css";

export function ConversationPage() {
  const { session, setSession, loading, error, reload } = useAuthSession();
  const expireSession = useCallback(() => setSession(null), [setSession]);

  if (loading || !session) return <div className="app">
    <header className="app-header home-header"><h1 className="home-brand">小智<span>你的 AI 学习助手</span></h1></header>
    <main className="app-body"><section className="panel conversation-login">
      {loading ? <p role="status">正在检查登录状态…</p> : <>
        <h2>登录后开始对话</h2><p>文字提问、拍题和追问都需要登录。完成的对话会自动保存到账户，方便下次继续学习。</p>
        {error && <p className="error" role="alert">{error}</p>}
        <Link className="conversation-login-link" href="/account">登录 / 注册</Link>
        <button className="text-button" onClick={() => { void reload(); }}>重新检查登录状态</button>
      </>}
    </section></main>
  </div>;
  return <ConversationWorkspace key={session.user.id} onSessionExpired={expireSession} />;
}

function ConversationWorkspace({ onSessionExpired }: { onSessionExpired: () => void }) {
  const { entries, busy, error, conversationId, askProblem, reply, openConversation, cancelReply, reset } = useConversation(onSessionExpired);
  const [imageError, setImageError] = useState("");
  const [composerKey, setComposerKey] = useState(0);
  const [showHistory, setShowHistory] = useState(false);
  const [viewingProblem, setViewingProblem] = useState<ProblemEntry | null>(null);
  const [context, setContext] = useState<FollowUpContext | null>(null);
  const [showLatest, setShowLatest] = useState(false);
  const scrollRef = useRef<HTMLElement>(null);
  const following = useRef(true);
  const started = entries.length > 0;
  const original = entries.find((entry): entry is ProblemEntry => entry.kind === "user");

  function startOver() {
    reset();
    setImageError("");
    setContext(null);
    setViewingProblem(null);
    setShowHistory(false);
    setShowLatest(false);
    following.current = true;
    setComposerKey((previous) => previous + 1);
  }

  async function selectConversation(id: string) {
    following.current = true;
    if (await openConversation(id)) {
      setImageError("");
      setContext(null);
      setShowHistory(false);
      setComposerKey((previous) => previous + 1);
    }
  }

  function ask(input: ProblemInput) {
    setImageError("");
    following.current = true;
    void askProblem(input);
  }

  function sendReply(message: ChatMessage) {
    following.current = true;
    return reply(message);
  }

  function viewProblem(problem: ProblemEntry) {
    following.current = false;
    setViewingProblem(problem);
  }

  function followUp(next: FollowUpContext) {
    following.current = false;
    setContext(next);
    document.getElementById(COMPOSER_INPUT_ID)?.focus({ preventScroll: true });
  }

  function jumpToLatest() {
    following.current = true;
    const current = scrollRef.current;
    current?.scrollTo({ top: current.scrollHeight, behavior: "auto" });
    setShowLatest(false);
  }

  useEffect(() => {
    if (started && !showHistory && following.current) {
      const current = scrollRef.current;
      current?.scrollTo({ top: current.scrollHeight, behavior: "auto" });
    }
  }, [entries, started, showHistory]);

  return <div className={`app tutoring-app${started ? " has-conversation" : ""}`}>
    <header className={`app-header${started || showHistory ? "" : " home-header"}`}>
      {started || showHistory ? <>
        <button className="header-action" disabled={busy} onClick={() => setShowHistory((value) => !value)} aria-expanded={showHistory}>{showHistory ? "返回" : "历史"}</button>
        <div className="tutor-title"><h1>小智老师</h1><span>你的 AI 学习助手</span></div>
        <button className="header-action" onClick={startOver} aria-label="换一道新题">新题</button>
      </> : <>
        <h1 className="home-brand">小智<span>你的 AI 学习助手</span></h1>
        <div className="home-actions"><button className="header-action" disabled={busy} onClick={() => setShowHistory(true)} aria-expanded={showHistory}>历史</button>
          <Link className="account-entry" href="/account" aria-label="我的账户" title="我的账户"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="12" cy="8" r="3.5" /><path d="M5 21v-2a7 7 0 0 1 14 0v2" /></svg></Link>
        </div>
      </>}
    </header>
    {original && !showHistory && <div className="current-problem">
      <button onClick={() => viewProblem(original)} className="current-problem-view">
        {original.image ? <img src={original.image} alt="" /> : <span className="current-problem-symbol" aria-hidden="true">题</span>}
        <span><small>当前题目</small><strong>{original.image ? "图片题目" : original.text}</strong></span><span className="current-problem-link">查看原题<ConversationIcon name="expand" width={15} height={15} /></span>
      </button>
      <button className="current-problem-new" onClick={startOver}><ConversationIcon name="plus" width={16} height={16} />换一题</button>
    </div>}
    <div className="conversation-scroll-region">
      <main ref={scrollRef} className="app-body" onScroll={() => {
        const current = scrollRef.current;
        if (!current || showHistory) return;
        const nearBottom = current.scrollHeight - current.scrollTop - current.clientHeight < 96;
        following.current = nearBottom;
        setShowLatest(started && !nearBottom);
      }}>
        {showHistory ? <><ConversationHistory selectedId={conversationId} busy={busy} onSelect={selectConversation} onSessionExpired={onSessionExpired} />{error && <p className="error" role="alert">{error}</p>}</>
          : started ? <MessageList entries={entries} busy={busy} onCancelReply={cancelReply} onViewProblem={viewProblem} onFollowUp={followUp} />
          : <Welcome busy={busy} onAsk={ask} onImageError={setImageError} />}
      </main>
      {showLatest && !showHistory && <button className="jump-latest" onClick={jumpToLatest}><ConversationIcon name="down" width={16} height={16} />回到最新</button>}
    </div>
    {!showHistory && <Composer key={composerKey} tutoring={started} busy={busy} error={error || imageError} context={context} onClearContext={() => setContext(null)} onReply={sendReply} />}
    {viewingProblem && <ProblemViewer problem={viewingProblem} onClose={() => setViewingProblem(null)} />}
  </div>;
}
