import { Markdown } from "@/shared/ui/Markdown";
import type { Entry } from "./entries";
import { WaitingBubble } from "./WaitingBubble";

interface MessageListProps {
  entries: Entry[];
  onRetake: () => void;
  onCancelSolving: () => void;
}

function TeacherRow({ children }: { children: React.ReactNode }) {
  return (
    <div className="row-teacher">
      <img className="avatar" src="/avatar.webp" alt="小智老师" width={36} height={36} />
      {children}
    </div>
  );
}

export function MessageList({ entries, onRetake, onCancelSolving }: MessageListProps) {
  return (
    <section className="messages" aria-live="polite">
      {entries.map((e) => {
        switch (e.kind) {
          case "user":
            return (
              <div key={e.id} className="bubble user">
                {e.image && <img src={e.image} alt="我拍的图片" />}
                {e.text && <Markdown text={e.text} />}
              </div>
            );
          case "problem":
            return (
              <TeacherRow key={e.id}>
                <div className="problem-card">
                  <div className="problem-head">
                    <span className="problem-tag">{e.problem.subject || "题目"}</span>
                    <span>我识别到的题目</span>
                  </div>
                  <Markdown text={e.problem.question} />
                  <button className="text-button" onClick={onRetake}>
                    识别有误？换一道题
                  </button>
                </div>
              </TeacherRow>
            );
          case "assistant":
            return (
              <TeacherRow key={e.id}>
                <div className="bubble teacher">
                  {e.text ? (
                    <Markdown text={e.text} />
                  ) : (
                    // 识别和解题可能很久，可以取消；老师回复通常几秒，不提供取消。
                    // key 用阶段：解题的等待消息会原地变成老师回复，换阶段时重新计时
                    <WaitingBubble
                      key={e.pending}
                      stage={e.pending ?? "replying"}
                      onCancel={e.pending === "replying" ? undefined : onCancelSolving}
                    />
                  )}
                </div>
              </TeacherRow>
            );
          case "notice":
            return (
              <TeacherRow key={e.id}>
                <div className="bubble teacher notice">{e.text}</div>
              </TeacherRow>
            );
        }
      })}
    </section>
  );
}
