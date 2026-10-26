import { createContext, useContext, useMemo, type ComponentPropsWithoutRef } from "react";
import type { Components, ExtraProps } from "react-markdown";
import { Markdown } from "@/shared/ui/Markdown";
import { ConversationIcon } from "./ConversationIcon";
import { rehypeLesson, type FollowUpContext } from "./lesson-markdown";

interface SolutionContentProps {
  text: string;
  id: string;
  onFollowUp?: (context: FollowUpContext) => void;
}

const FollowUpHandler = createContext<SolutionContentProps["onFollowUp"]>(undefined);

function LessonSection({ node, children, ...props }: ComponentPropsWithoutRef<"section"> & ExtraProps) {
  const onFollowUp = useContext(FollowUpHandler);
  const context = node?.data?.followUp;
  return <section {...props}>
    {children}
    {context && onFollowUp && <button className="step-follow-up" onClick={() => onFollowUp(context)} aria-label={`追问：${context.label}`}>
      <ConversationIcon name="question" width={17} height={17} />追问这一步<span aria-hidden="true">↗</span>
    </button>}
  </section>;
}

// 稳定组件类型，流式更新时保留公式滚动位置与当前文本选择。
const components: Components = { section: LessonSection };

export function SolutionContent({ text, id, onFollowUp }: SolutionContentProps) {
  const plugins = useMemo(() => [[rehypeLesson, { id }] as [typeof rehypeLesson, { id: string }]], [id]);
  return <FollowUpHandler.Provider value={onFollowUp}>
    <Markdown text={text} rehypePlugins={plugins} components={components} />
  </FollowUpHandler.Provider>;
}
