import type { ChatMessage } from "@ai-tutor/shared";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";

const DEFAULT_IMAGE_TEXT = "请直接解答图片中的题目，并说明解题步骤。";

export function toDurableMessage(message: ChatMessage): Message {
  if (message.role === "user") {
    if (!message.image)
      return { role: "user", content: message.content, timestamp: Date.now() };
    const match = /^data:(image\/[a-z]+);base64,(.*)$/s.exec(message.image);
    if (!match) throw new Error("Invalid tutoring image data URL");
    return {
      role: "user",
      timestamp: Date.now(),
      content: [
        { type: "image", mimeType: match[1], data: match[2] },
        { type: "text", text: message.content || DEFAULT_IMAGE_TEXT },
      ],
    };
  }
  return {
    role: "assistant",
    content: [{ type: "text", text: message.content }],
    api: "ai-tutor",
    provider: "ai-tutor",
    model: "tutor",
    stopReason: "stop",
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

export function sameTranscript(
  actual: readonly Message[],
  expected: readonly Message[],
): boolean {
  const comparable = (message: Message) => ({
    role: message.role,
    content:
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : message.content,
  });
  return (
    JSON.stringify(actual.map(comparable)) ===
    JSON.stringify(expected.map(comparable))
  );
}

export async function importTranscript(
  tx: Tx,
  id: ConversationId,
  messages: readonly Message[],
): Promise<void> {
  for (const message of messages) {
    await tx.appendEntry(id, { kind: "tutoring.import", model: [message] });
  }
}

export function userInput(message: Message): UserMessage["content"] {
  if (message.role !== "user")
    throw new Error("Tutoring input must end in a user message");
  return message.content;
}
