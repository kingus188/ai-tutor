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
      <header className="app-header">
        <span className="header-side"><Link className="header-action" href="/account" style={{ display: "inline-flex", alignItems: "center", textDecoration: "none" }}>账户</Link><Link className="header-action" href="/learning" style={{ display: "inline-flex", alignItems: "center", textDecoration: "none" }}>学习空间</Link></span>
        <h1>{started ? "小智老师" : ""}</h1>
        <span className="header-side">
          {started && (
            <button className="header-action" onClick={startOver} aria-label="新对话">
              新题
            </button>
          )}
        </span>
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
