import { Markdown } from "@/shared/ui/Markdown";
import type { Entry } from "./entries";
import { WaitingBubble } from "./WaitingBubble";

interface MessageListProps {
  entries: Entry[];
  onCancelReply: () => void;
}

function TeacherRow({ children }: { children: React.ReactNode }) {
  return (
    <div className="row-teacher">
      <img className="avatar" src={`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/avatar.webp`} alt="小智老师" width={36} height={36} />
      {children}
    </div>
  );
}

export function MessageList({ entries, onCancelReply }: MessageListProps) {
  return (
    <section className="messages" aria-live="polite">
      {entries.map((entry) => {
        if (entry.kind === "user") return (
          <div key={entry.id} className="bubble user">
            {entry.image && <img src={entry.image} alt="我拍的图片" />}
            {entry.text && <Markdown text={entry.text} />}
          </div>
        );
        return (
          <TeacherRow key={entry.id}>
            <div className={`bubble teacher${entry.kind === "notice" ? " notice" : ""}`}>
              {entry.kind === "assistant" && entry.reasoning && (
                // 正文出来前展开显示思考进度，之后默认收起
                <details className="reasoning" open={!entry.text}>
                  <summary>{entry.text || !entry.pending ? "思考过程" : "正在思考…"}</summary>
                  <p>{entry.reasoning}</p>
                </details>
              )}
              {entry.text ? <Markdown text={entry.text} /> : (
                <WaitingBubble stage="replying" onCancel={onCancelReply} />
              )}
              {entry.kind === "assistant" && entry.pending && entry.text && (
                <button className="text-button" onClick={onCancelReply}>停止生成</button>
              )}
            </div>
          </TeacherRow>
        );
      })}
    </section>
  );
}
