"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Composer } from "./Composer";
import { MessageList } from "./MessageList";
import { useConversation } from "./use-conversation";
import { Welcome } from "./Welcome";

// 整个应用就是一个对话：没有内容时显示欢迎区，提问后在同一页展开对话
export function ConversationPage() {
  const { entries, busy, error, askProblem, reply, cancelReply, reset } = useConversation();
  const [imageError, setImageError] = useState("");
  const [conversationId, setConversationId] = useState(0);
  const bottomRef = useRef<HTMLDivElement>(null);
  const started = entries.length > 0;

  // 开启新对话时中断旧请求并清空历史。
  function startOver() {
    reset();
    setImageError("");
    setConversationId((previous) => previous + 1);
  }

  useEffect(() => {
    if (started) bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [entries, started]);

  return (
    <div className="app">
      <header className={`app-header${started ? "" : " home-header"}`}>
        {started ? (
          <>
            <span aria-hidden="true" />
            <h1>小智老师</h1>
            <button className="header-action" onClick={startOver} aria-label="新对话">新题</button>
          </>
        ) : (
          <>
            <h1 className="home-brand">小智<span>你的 AI 学习助手</span></h1>
            <Link className="account-entry" href="/account" aria-label="我的账户 / 登录" title="我的账户 / 登录">
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <circle cx="12" cy="8" r="3.5" />
                <path d="M5 21v-2a7 7 0 0 1 14 0v2" />
              </svg>
            </Link>
          </>
        )}
      </header>

      <main className="app-body">
        {started ? (
          <MessageList entries={entries} onCancelReply={cancelReply} />
        ) : (
          <Welcome busy={busy} onAsk={askProblem} onImageError={setImageError} />
        )}
        <div ref={bottomRef} />
      </main>

      <Composer
        key={conversationId}
        tutoring={started}
        busy={busy}
        error={error || imageError}
        onAsk={(input) => {
          setImageError("");
          askProblem(input);
        }}
        onReply={reply}
        onNewProblem={startOver}
      />
    </div>
  );
}
