import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { FilePart, LanguageModel, TextStreamPart, ToolSet } from "ai";

interface ChatModelOptions {
  apiKey: string;
  baseURL: string;
  model: string;
}

// 用标准的 chat completions 协议接入：阿里云百炼、豆包、智谱、New API 等网关都支持。
// 业务模块只依赖 AI SDK 的 LanguageModel，换厂商只改这里。
export function createChatModel({ apiKey, baseURL, model }: ChatModelOptions): LanguageModel {
  return createOpenAICompatible({ name: "llm", apiKey, baseURL }).chatModel(model);
}

// 前端传来的是 data URL（已由 shared 里的 schema 校验过格式）
export function imagePart(dataUrl: string): FilePart {
  const match = dataUrl.match(/^data:(image\/[a-z]+);base64,(.*)$/s);
  if (!match) throw new Error("不是 base64 图片 data URL");
  return { type: "file", mediaType: match[1], data: match[2] };
}

// 把 streamText 的完整事件流转成纯文字流，并且先等到第一段文字再返回。
// AI SDK 的 textStream 遇到模型报错时只会静默结束，所以这里读带 error 事件的完整流：
// 第一段文字之前出错就抛出，调用方还能返回正常的错误状态码；之后出错在迭代时抛出
export async function startTextStream(stream: AsyncIterable<TextStreamPart<ToolSet>>): Promise<AsyncIterable<string>> {
  const iterator = stream[Symbol.asyncIterator]();

  async function nextText(): Promise<string | null> {
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      const part = next.value;
      if (part.type === "text-delta") return part.text;
      if (part.type === "error") throw part.error;
      if (part.type === "abort") throw new Error("模型输出被中断");
    }
    return null;
  }

  const first = await nextText();
  return (async function* () {
    for (let text = first; text !== null; text = await nextText()) yield text;
  })();
}
