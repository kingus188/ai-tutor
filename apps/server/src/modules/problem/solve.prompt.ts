import { readTag } from "./tagged-output";

export function solvePrompt(question: string, hasImage: boolean): string {
  const source = hasImage
    ? "题目文字由原图识别得到，图形条件如与原图不一致，以原图为准。"
    : "";
  return `你是一位经验丰富的初中老师。请详细解答下面这道题，首次就给出完整解题过程，不要只给最终答案。${source}
先说明思路，再分步解释所用公式、定理或材料依据、计算过程和每一步的原因，最后给出结论。不要跳过关键步骤。

题目：
${question}

严格按下面的格式输出，不要输出其他内容：
<answer>最终答案</answer>
<steps>必填：解题思路和详细解题过程，分步编号，并解释每一步的依据和必要计算</steps>
<points>考查的知识点，用顿号分隔</points>`;
}

export type SolveOutput =
  { ok: true; answer: string; steps: string; points: string } | { ok: false };

export function parseSolveOutput(text: string): SolveOutput {
  const answer = readTag(text, "answer");
  const steps = readTag(text, "steps");
  if (!answer || !steps) return { ok: false };
  return { ok: true, answer, steps, points: readTag(text, "points") };
}
