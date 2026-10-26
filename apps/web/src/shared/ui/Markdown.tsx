import ReactMarkdown, { type Options } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkMath from "remark-math";
import { normalizeMathDelimiters } from "../lib/normalize-math";

interface MarkdownProps {
  text: string;
  components?: Options["components"];
  rehypePlugins?: Options["rehypePlugins"];
}

// 先在同一棵 Markdown 树上整理内容，再渲染公式，保留跨段引用与代码。
export function Markdown({ text, components, rehypePlugins = [] }: MarkdownProps) {
  return (
    <ReactMarkdown remarkPlugins={[remarkMath]} rehypePlugins={[...(rehypePlugins ?? []), rehypeKatex]} components={components}>
      {normalizeMathDelimiters(text)}
    </ReactMarkdown>
  );
}
