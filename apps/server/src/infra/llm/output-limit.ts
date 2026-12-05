import type { LanguageModelMiddleware } from "ai";

/** Every call gets the deployment's output budget (LLM_MAX_OUTPUT_TOKENS) at most. */
export function llmOutputLimit(options: {
  maxOutputTokens: number;
}): LanguageModelMiddleware {
  const { maxOutputTokens } = options;
  return {
    specificationVersion: "v4",
    async transformParams({ params }) {
      params.abortSignal?.throwIfAborted();
      return {
        ...params,
        maxOutputTokens: Math.min(
          params.maxOutputTokens ?? maxOutputTokens,
          maxOutputTokens,
        ),
      };
    },
  };
}
