import { readTag } from "./tagged-output";

export function solvePrompt(question: string, hasImage: boolean): string {
  const source = hasImage ? "题目文字由原图识别得到，图形条件如与原图不一致，以原图为准。" : "";
  return `你是一位经验丰富的初中老师。请认真解出下面这道题。${source}

题目：
${question}

严格按下面的格式输出，不要输出其他内容：
<answer>最终答案</answer>
<steps>完整解题步骤，分步编号</steps>
<points>考查的知识点，用顿号分隔</points>`;
}

export type SolveOutput = { ok: true; answer: string; steps: string; points: string } | { ok: false };

export function parseSolveOutput(text: string): SolveOutput {
  const answer = readTag(text, "answer");
  if (!answer) return { ok: false };
  return { ok: true, answer, steps: readTag(text, "steps"), points: readTag(text, "points") };
}
