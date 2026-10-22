import { readTag } from "./tagged-output";

export const RECOGNIZE_PROMPT = `你是一位细心的初中老师。学生提交了一道题，可能是拍的照片，也可能是直接输入的文字。
请把题目完整、准确地写出来，不要解题：
- 公式用 LaTeX（行内 $...$，独立公式 $$...$$）。文字输入时可以整理格式，但不要改变题意。
- 有图形或图表时，只描述图中实际画出和标注的内容（点、线段、角的标注、数据），不要推测、补充或添加图中没有的线段和条件。
- 图里有多道题时只写最完整、最清晰的一道。

严格按下面的格式输出，不要输出其他内容：
<subject>学科，只能是：语文、数学、英语、物理、化学、生物、历史、地理、道德与法治 之一</subject>
<question>题目</question>

如果没有可识别的题目（比如图片太模糊，或者输入的不是一道题），只输出：<error>一句话说明原因，并告诉学生怎么做</error>`;

export type RecognizeOutput =
  | { ok: true; subject: string; question: string }
  | { ok: false; reason: string };

export function parseRecognizeOutput(text: string): RecognizeOutput {
  const reason = readTag(text, "error");
  if (reason) return { ok: false, reason };
  const question = readTag(text, "question");
  if (!question)
    return { ok: false, reason: "没能识别出题目，请换个角度重新拍一张" };
  return { ok: true, subject: readTag(text, "subject"), question };
}
