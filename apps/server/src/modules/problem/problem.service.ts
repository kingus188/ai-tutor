import type {
  RecognizeProblemResponse,
  SolveProblemRequest,
  SolveProblemResponse,
} from "@ai-tutor/shared";
import { generateText, type LanguageModel, type UserContent } from "ai";
import { AppError } from "../../http/errors";
import { imagePart, rethrowModelAppError } from "../../infra/llm/ai-sdk";
import { callLabel } from "../../infra/llm/call-log";
import { parseRecognizeOutput, RECOGNIZE_PROMPT } from "./recognize.prompt";
import { parseSolveOutput, solvePrompt } from "./solve.prompt";

interface ProblemServiceDeps {
  model: LanguageModel;
}

// 拍照或打字，二选一；model 可选，只用指定的模型
export type ProblemInput = ({ image: string } | { text: string }) & {
  model?: string;
};

// signal：学生取消或断开连接时中断模型调用，不再继续消耗费用
export interface ProblemService {
  // 第一步：只识别题目，尽快显示给学生
  recognize(
    input: ProblemInput,
    signal?: AbortSignal,
  ): Promise<RecognizeProblemResponse>;
  // 可选的结构化解题接口，直接返回答案、步骤和知识点。
  solve(
    request: SolveProblemRequest,
    signal?: AbortSignal,
  ): Promise<SolveProblemResponse>;
}

export function createProblemService({
  model,
}: ProblemServiceDeps): ProblemService {
  async function ask(
    content: UserContent,
    signal: AbortSignal | undefined,
    step: "recognize" | "solve",
    requested: string | undefined,
  ): Promise<string> {
    try {
      const { text } = await generateText({
        model,
        messages: [{ role: "user", content }],
        abortSignal: signal,
        providerOptions: callLabel(step, requested),
      });
      return text;
    } catch (err) {
      if (signal?.aborted)
        throw new AppError(400, "REQUEST_CANCELLED", "已取消");
      rethrowModelAppError(err);
      console.error(`problem ${step}: llm call failed`, err);
      throw new AppError(
        502,
        "LLM_UNAVAILABLE",
        "AI 服务暂时不可用，请稍后再试",
      );
    }
  }

  return {
    async recognize(input, signal) {
      const content: UserContent =
        "image" in input
          ? [imagePart(input.image), { type: "text", text: RECOGNIZE_PROMPT }]
          : `${RECOGNIZE_PROMPT}\n\n学生输入的题目：\n${input.text}`;

      const output = parseRecognizeOutput(
        await ask(content, signal, "recognize", input.model),
      );
      if (!output.ok) {
        console.warn("problem recognize: unrecognized", output.reason);
        throw new AppError(422, "PROBLEM_UNRECOGNIZED", output.reason);
      }
      return { subject: output.subject, question: output.question };
    },

    async solve({ question, image, model: requested }, signal) {
      const prompt = solvePrompt(question, Boolean(image));
      const content: UserContent = image
        ? [imagePart(image), { type: "text", text: prompt }]
        : prompt;

      const output = parseSolveOutput(
        await ask(content, signal, "solve", requested),
      );
      if (!output.ok) {
        console.warn(
          "problem solve: missing answer or solution steps in model output",
        );
        throw new AppError(
          502,
          "SOLVE_FAILED",
          "老师这次没能给出完整解答，请重试或换一道题",
        );
      }
      return {
        answer: output.answer,
        steps: output.steps,
        points: output.points,
      };
    },
  };
}
