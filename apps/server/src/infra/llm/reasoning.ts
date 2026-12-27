import { reasoningEfforts, type ReasoningEffort } from "@ai-tutor/shared";
import type { ModelProfile } from "../../config";

export const isMiniMaxM4 = (model: string) => /^minimax-m4$/i.test(model);

export const isGptText = (model: string) =>
  /^gpt-\d/i.test(model) &&
  !/-(?:audio|realtime|transcribe|tts|image)/i.test(model);

export const isGpt6 = (model: string) =>
  /^gpt-6(?:[.-]|$)/i.test(model) && isGptText(model);

export function gpt6Effort(effort: ReasoningEffort): ReasoningEffort {
  return effort === "none" || effort === "minimal" ? "low" : effort;
}

export function gptEffort(
  model: string,
  overrides: Record<string, unknown>,
  taskEffort: unknown,
) {
  const reasoning = overrides.reasoning;
  const profileEffort =
    reasoning && typeof reasoning === "object" && "effort" in reasoning
      ? reasoning.effort
      : overrides.reasoning_effort;
  const configured = reasoningEfforts.find(
    (value) => value === (taskEffort ?? profileEffort),
  );
  if (configured) return isGpt6(model) ? gpt6Effort(configured) : configured;
  if (!isGpt6(model)) return;
  switch (model.toLowerCase()) {
    case "gpt-6-luna":
      return "low";
    case "gpt-6.3-astra":
      return "high";
    default:
      return "medium";
  }
}

export function supportedEfforts(profile: ModelProfile): ReasoningEffort[] {
  const gpt6 = isGpt6(profile.model);
  if (isMiniMaxM4(profile.model) || gpt6) {
    const declared = gpt6
      ? profile.supportedReasoningEfforts?.map(gpt6Effort)
      : profile.supportedReasoningEfforts;
    const supported: ReasoningEffort[] = [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ];
    return supported.filter((effort) => !declared || declared.includes(effort));
  }
  // A gateway alias need not name the upstream model. Use its declared
  // capabilities, or the one effort already in its legacy configuration.
  return (
    profile.supportedReasoningEfforts ??
    reasoningEfforts.filter(
      (effort) => effort === profile.requestOverrides?.reasoning_effort,
    )
  );
}
