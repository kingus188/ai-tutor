// 模型按 <tag>...</tag> 输出结果，而不是 JSON：模型输出 LaTeX 时经常忘记转义反斜杠，JSON 会解析失败
export function readTag(text: string, tag: string): string {
  const match = text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return match ? match[1].trim() : "";
}
