import { useEffect, useRef, useState } from "react";
import { Markdown } from "@/shared/ui/Markdown";
import { ConversationIcon } from "./ConversationIcon";
import type { Entry } from "./entries";

export type ProblemEntry = Extract<Entry, { kind: "user" }>;

export function ProblemViewer({ problem, onClose }: { problem: ProblemEntry; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [zoom, setZoom] = useState(1);
  useEffect(() => {
    const current = dialog.current;
    current?.showModal();
    return () => { current?.close(); };
  }, []);

  return <dialog ref={dialog} className="problem-viewer" aria-labelledby="problem-viewer-title" onClose={() => { if (!dialog.current?.open) onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
    <div className="problem-viewer-shell">
      <header className="problem-viewer-header">
        <div><h2 id="problem-viewer-title">查看原题</h2><p>{problem.image ? "放大后可横向、纵向滚动查看" : "你提交的题目"}</p></div>
        <button className="icon-button" onClick={() => dialog.current?.close()} aria-label="关闭原题"><ConversationIcon name="close" /></button>
      </header>
      {problem.image && <div className="problem-zoom" aria-label="图片缩放">
        <button className="icon-button" disabled={zoom <= 1} onClick={() => setZoom((value) => Math.max(1, value - 0.5))} aria-label="缩小原题"><ConversationIcon name="minus" /></button>
        <output aria-live="polite">{zoom * 100}%</output>
        <button className="icon-button" disabled={zoom >= 3} onClick={() => setZoom((value) => Math.min(3, value + 0.5))} aria-label="放大原题"><ConversationIcon name="plus" /></button>
      </div>}
      <div className="problem-viewer-content">
        {problem.image && <img src={problem.image} alt="提交的完整题目图片" style={{ width: `${zoom * 100}%` }} />}
        {problem.text && <div className="problem-viewer-text"><Markdown text={problem.text} /></div>}
      </div>
    </div>
  </dialog>;
}
