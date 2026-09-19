import type { RecognizeProblemResponse, SolveProblemRequest, SolveProblemResponse } from "@ai-tutor/shared";
import { generateText, type LanguageModel, type UserContent } from "ai";
import { AppError } from "../../http/errors";
import type { Sealer } from "../../infra/crypto/sealer";
import { imagePart } from "../../infra/llm/ai-sdk";
import { parseRecognizeOutput, RECOGNIZE_PROMPT } from "./recognize.prompt";
import { parseSolveOutput, solvePrompt } from "./solve.prompt";
import type { Solution } from "./solution";

interface ProblemServiceDeps {
  model: LanguageModel;
  sealer: Sealer;
}

// 拍照或打字，二选一
export type ProblemInput = { image: string } | { text: string };

// signal：学生取消或断开连接时中断模型调用，不再继续消耗费用
export interface ProblemService {
  // 第一步：只识别题目，尽快显示给学生
  recognize(input: ProblemInput, signal?: AbortSignal): Promise<RecognizeProblemResponse>;
  // 第二步：解题，返回加密后的标准解答
  solve(request: SolveProblemRequest, signal?: AbortSignal): Promise<SolveProblemResponse>;
  openSolution(token: string): Solution;
}

// 识别和解题分成两次调用：识别较快（图形题约 20 秒），解题较慢（可能一分钟以上），
// 学生可以先看到题目。解答目前加密放在客户端；接入数据库后改为保存到 problems 表，token 换成题目 id。
export function createProblemService({ model, sealer }: ProblemServiceDeps): ProblemService {
  async function ask(content: UserContent, signal: AbortSignal | undefined, step: string): Promise<string> {
    try {
      const { text } = await generateText({ model, messages: [{ role: "user", content }], abortSignal: signal });
      return text;
    } catch (err) {
      if (signal?.aborted) throw new AppError(400, "REQUEST_CANCELLED", "已取消");
      console.error(`problem ${step}: llm call failed`, err);
      throw new AppError(502, "LLM_UNAVAILABLE", "AI 服务暂时不可用，请稍后再试");
    }
  }

  return {
    async recognize(input, signal) {
      const content: UserContent =
        "image" in input
          ? [imagePart(input.image), { type: "text", text: RECOGNIZE_PROMPT }]
          : `${RECOGNIZE_PROMPT}\n\n学生输入的题目：\n${input.text}`;

      const output = parseRecognizeOutput(await ask(content, signal, "recognize"));
      if (!output.ok) {
        console.warn("problem recognize: unrecognized", output.reason);
        throw new AppError(422, "PROBLEM_UNRECOGNIZED", output.reason);
      }
      return { subject: output.subject, question: output.question };
    },

    async solve({ subject, question, image }, signal) {
      const prompt = solvePrompt(question, Boolean(image));
      const content: UserContent = image ? [imagePart(image), { type: "text", text: prompt }] : prompt;

      const output = parseSolveOutput(await ask(content, signal, "solve"));
      if (!output.ok) {
        console.warn("problem solve: no answer in model output");
        throw new AppError(502, "SOLVE_FAILED", "老师这次没能解出这道题，请重试或换一道题");
      }
      const solution: Solution = { subject, question, answer: output.answer, steps: output.steps, points: output.points };
      return { token: sealer.seal(solution) };
    },

    openSolution(token) {
      try {
        return sealer.unseal<Solution>(token);
      } catch {
        throw new AppError(400, "PROBLEM_TOKEN_INVALID", "题目已失效，请重新拍题");
      }
    },
  };
}
