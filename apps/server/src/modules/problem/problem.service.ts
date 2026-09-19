import type { SolveProblemResponse } from "@ai-tutor/shared";
import { generateText, type LanguageModel, type UserContent } from "ai";
import { AppError } from "../../http/errors";
import type { Sealer } from "../../infra/crypto/sealer";
import { imagePart } from "../../infra/llm/ai-sdk";
import { parseSolveOutput, SOLVE_PROMPT } from "./solve.prompt";
import type { Solution } from "./solution";

interface ProblemServiceDeps {
  model: LanguageModel;
  sealer: Sealer;
}

// 拍照或打字，二选一
export type ProblemInput = { image: string } | { text: string };

export interface ProblemService {
  // signal：学生取消或断开连接时中断模型调用，不再继续消耗费用
  solve(input: ProblemInput, signal?: AbortSignal): Promise<SolveProblemResponse>;
  openSolution(token: string): Solution;
}

// ponytail: 识别和解题合并成一次模型调用。难题准确率不够时，拆出一次调用交给推理更强的模型解题。
// 解答目前加密放在客户端；接入数据库后改为保存到 problems 表，token 换成题目 id。
export function createProblemService({ model, sealer }: ProblemServiceDeps): ProblemService {
  return {
    async solve(input, signal) {
      const content: UserContent =
        "image" in input
          ? [imagePart(input.image), { type: "text", text: SOLVE_PROMPT }]
          : `${SOLVE_PROMPT}\n\n学生输入的题目：\n${input.text}`;

      let text: string;
      try {
        ({ text } = await generateText({ model, messages: [{ role: "user", content }], abortSignal: signal }));
      } catch (err) {
        if (signal?.aborted) throw new AppError(400, "REQUEST_CANCELLED", "已取消");
        console.error("problem solve: llm call failed", err);
        throw new AppError(502, "LLM_UNAVAILABLE", "AI 服务暂时不可用，请稍后再试");
      }

      const output = parseSolveOutput(text);
      if (!output.ok) {
        console.warn("problem solve: unrecognized", output.reason);
        throw new AppError(422, "PROBLEM_UNRECOGNIZED", output.reason);
      }

      const { solution } = output;
      return { subject: solution.subject, question: solution.question, token: sealer.seal(solution) };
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
