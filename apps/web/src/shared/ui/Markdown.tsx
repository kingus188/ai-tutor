import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkMath from "remark-math";
import { normalizeMathDelimiters } from "../lib/normalize-math";

interface MarkdownProps {
  text: string;
}

// 渲染题目和老师回复，支持 LaTeX 公式
export function Markdown({ text }: MarkdownProps) {
  return (
    <ReactMarkdown remarkPlugins={[remarkMath]} rehypePlugins={[rehypeKatex]}>
      {normalizeMathDelimiters(text)}
    </ReactMarkdown>
  );
}
