import type { Solution } from "./solution";

export const SOLVE_PROMPT = `你是一位经验丰富的初中老师。学生提交了一道题，可能是拍的照片，也可能是直接输入的文字。

请完成两件事：
1. 把题目完整、规范地写出来（文字输入时可以整理格式，但不要改变题意）。公式用 LaTeX（行内 $...$，独立公式 $$...$$）。有几何图形、图表或示意图时，用文字准确描述图中所有已知条件（点、线、角、数据、标注）。图里有多道题时只转写最完整、最清晰的一道。
2. 认真解出这道题。

严格按下面的格式输出，不要输出其他内容：
<subject>学科，只能是：语文、数学、英语、物理、化学、生物、历史、地理、道德与法治 之一</subject>
<question>题目原文</question>
<answer>最终答案</answer>
<steps>完整解题步骤，分步编号</steps>
<points>考查的知识点，用顿号分隔</points>

如果没有可识别的题目（比如图片太模糊，或者输入的不是一道题），只输出：<error>一句话说明原因，并告诉学生怎么做</error>`;

export type SolveOutput = { ok: true; solution: Solution } | { ok: false; reason: string };

// 用 <tag>...</tag> 而不是 JSON：模型输出 LaTeX 时经常忘记转义反斜杠，JSON 会解析失败
function readTag(text: string, tag: string): string {
  const match = text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return match ? match[1].trim() : "";
}

export function parseSolveOutput(text: string): SolveOutput {
  const reason = readTag(text, "error");
  if (reason) return { ok: false, reason };

  const solution: Solution = {
    subject: readTag(text, "subject"),
    question: readTag(text, "question"),
    answer: readTag(text, "answer"),
    steps: readTag(text, "steps"),
    points: readTag(text, "points"),
  };
  if (!solution.question || !solution.answer) {
    return { ok: false, reason: "没能识别出题目，请换个角度重新拍一张" };
  }
  return { ok: true, solution };
}
