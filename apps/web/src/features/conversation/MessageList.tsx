import { Markdown } from "@/shared/ui/Markdown";
import { ConversationIcon } from "./ConversationIcon";
import type { Entry } from "./entries";
import type { FollowUpContext } from "./lesson-markdown";
import type { ProblemEntry } from "./ProblemViewer";
import { SolutionContent } from "./SolutionContent";
import { WaitingBubble } from "./WaitingBubble";

interface MessageListProps {
  entries: Entry[];
  busy: boolean;
  onCancelReply: () => void;
  onViewProblem: (problem: ProblemEntry) => void;
  onFollowUp: (context: FollowUpContext) => void;
}

export function MessageList({ entries, busy, onCancelReply, onViewProblem, onFollowUp }: MessageListProps) {
  const original = entries.find((entry) => entry.kind === "user");
  return <section className="messages" aria-label="题目与讲解">
    {entries.map((entry) => {
      if (entry.kind === "user") {
        if (entry === original) return <article key={entry.id} className="source-problem" aria-label="本次原题">
          <div className="source-problem-header"><div><span className="source-eyebrow">本次题目</span><h2>{entry.image ? "图片题目" : "文字题目"}</h2></div>
            <button className="source-view-button" onClick={() => onViewProblem(entry)}><ConversationIcon name="expand" width={16} height={16} />查看原题</button>
          </div>
          {entry.image && <button className="source-image" onClick={() => onViewProblem(entry)} aria-label="放大查看题目图片"><img src={entry.image} alt="原题预览" /><span><ConversationIcon name="expand" width={14} height={14} />点击放大</span></button>}
          {entry.text && !(entry.image && entry.text === "请解答图片中的题目。") && <div className="source-text"><Markdown text={entry.text} /></div>}
        </article>;
        return <article key={entry.id} className="student-message" aria-label="我的追问">
          {entry.image && <button className="student-image" onClick={() => onViewProblem(entry)} aria-label="放大查看补充图片"><img src={entry.image} alt="补充的图片" /></button>}
          {entry.text && <Markdown text={entry.text} />}
        </article>;
      }
      return <article key={entry.id} className="teacher-message" aria-label={entry.kind === "notice" ? "提示" : "小智老师的讲解"}>
        <div className="teacher-heading"><img src={`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/avatar.webp`} alt="" width={28} height={28} /><strong>小智老师</strong><span>{entry.kind === "assistant" && entry.pending ? "正在讲解…" : entry.kind === "notice" ? "提示" : "一起理解每一步"}</span></div>
        <div className={`solution-sheet${entry.kind === "notice" ? " reply-notice" : ""}`}>
          {entry.kind === "assistant" && entry.reasoning && <details className="reasoning" open={!entry.text}>
            <summary>{entry.text || !entry.pending ? "思考过程" : "正在思考…"}</summary><p>{entry.reasoning}</p>
          </details>}
          {entry.text ? entry.kind === "assistant"
            ? <SolutionContent text={entry.text} id={`reply-${entry.id}`} onFollowUp={!busy && !entry.pending ? onFollowUp : undefined} />
            : <Markdown text={entry.text} />
            : <WaitingBubble stage="replying" onCancel={onCancelReply} />}
          {entry.kind === "assistant" && entry.pending && entry.text && <button className="text-button stop-reply" onClick={onCancelReply}>停止生成</button>}
        </div>
      </article>;
    })}
  </section>;
}
