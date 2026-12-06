import { reasoningEfforts, type ReasoningEffort } from "@ai-tutor/shared";
import type { ModelProfile } from "../../config";

export const isMiniMaxM4 = (model: string) => /^minimax-m4$/i.test(model);

export function supportedEfforts(profile: ModelProfile): ReasoningEffort[] {
  if (isMiniMaxM4(profile.model)) {
    const supported: ReasoningEffort[] = [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ];
    return supported.filter(
      (effort) =>
        !profile.supportedReasoningEfforts ||
        profile.supportedReasoningEfforts.includes(effort),
    );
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
