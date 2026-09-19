"use client";

import { useEffect, useRef, useState } from "react";
import { Composer } from "./Composer";
import { MessageList } from "./MessageList";
import { useConversation } from "./use-conversation";
import { Welcome } from "./Welcome";

// 整个应用就是一个对话：没有内容时显示欢迎区，提问后在同一页展开对话
export function ConversationPage() {
  const { entries, problem, busy, error, askProblem, reply, cancelSolving, reset } = useConversation();
  const [imageError, setImageError] = useState("");
  const bottomRef = useRef<HTMLDivElement>(null);
  const started = entries.length > 0;

  // 换题时先取消还在进行的识别或解题，不再继续消耗费用
  function startOver() {
    cancelSolving();
    reset();
  }

  useEffect(() => {
    if (started) bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [entries, started]);

  return (
    <div className="app">
      <header className="app-header">
        <span className="header-side" />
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
          <MessageList entries={entries} onRetake={startOver} onCancelSolving={cancelSolving} />
        ) : (
          <Welcome busy={busy} onAsk={askProblem} onImageError={setImageError} />
        )}
        <div ref={bottomRef} />
      </main>

      <Composer
        tutoring={problem !== null}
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
