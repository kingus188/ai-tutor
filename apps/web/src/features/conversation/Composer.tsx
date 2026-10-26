"use client";

import { type ChatMessage } from "@ai-tutor/shared";
import { type ClipboardEvent, useRef, useState } from "react";
import type { ProblemInput } from "@/shared/api/client";
import { compressImage } from "@/shared/lib/compress-image";
import { CameraInput } from "@/shared/ui/CameraInput";

export const COMPOSER_INPUT_ID = "composer-input";

interface ComposerProps {
  // 已经有题目时，输入内容是回复老师；否则是提交一道新题
  tutoring: boolean;
  busy: boolean;
  error: string;
  onAsk: (input: ProblemInput) => void;
  onReply: (message: ChatMessage) => Promise<boolean>;
  onNewProblem: () => void;
}

export function Composer({ tutoring, busy, error, onAsk, onReply, onNewProblem }: ComposerProps) {
  const [input, setInput] = useState("");
  const [draftImage, setDraftImage] = useState<string | null>(null);
  const [imageError, setImageError] = useState("");
  const [readingImage, setReadingImage] = useState(false);
  const imageReadPending = useRef(false);
  const locked = busy || readingImage;

  async function reply(content: string) {
    const text = content.trim() || (draftImage && !tutoring ? "请解答图片中的题目。" : "");
    if (!text && !draftImage) return;
    const message: ChatMessage = draftImage ? { role: "user", content: text, image: draftImage } : { role: "user", content: text };
    setInput("");
    setDraftImage(null);
    // 发送失败时把学生输入的内容还回去，可以直接重发
    if (!(await onReply(message))) {
      setInput(content);
      if (message.image) setDraftImage(message.image);
    }
  }

  function submitTyped() {
    if (busy || imageReadPending.current) return;
    if (tutoring || draftImage) {
      void reply(input);
    } else if (input.trim()) {
      onAsk({ text: input.trim() });
      setInput("");
    }
  }

  // 输入框中的图片先预览，确认后随文字一起发送。
  async function handleImage(file: File) {
    if (busy || imageReadPending.current) return;
    imageReadPending.current = true;
    setReadingImage(true);
    setImageError("");
    try {
      setDraftImage(await compressImage(file));
    } catch {
      setImageError("图片读取失败，请换一张");
    } finally {
      imageReadPending.current = false;
      setReadingImage(false);
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const images = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith("image/"));
    if (!images.length) return;
    // 只接管图片，普通文字仍由浏览器按光标位置粘贴。
    event.preventDefault();
    if (busy || imageReadPending.current) {
      setImageError("正在处理，请稍后再粘贴图片");
    } else if (images.length > 1) {
      setImageError("每条消息支持一张图片，请逐张粘贴");
    } else {
      void handleImage(images[0]);
    }
  }

  const shownError = error || imageError;

  return (
    <footer className="composer">
      {shownError && (
        <p className="error" role="alert">
          {shownError}
        </p>
      )}
      {draftImage && (
        <div className="draft">
          <img src={draftImage} alt="待发送的图片" />
          <button className="draft-remove" onClick={() => setDraftImage(null)} disabled={locked} aria-label="移除图片">
            ×
          </button>
        </div>
      )}
      {tutoring && (
        <div className="chips">
          <button className="chip" onClick={onNewProblem} disabled={locked}>
            ➕ 换一道题
          </button>
        </div>
      )}
      <div className="input-pill" aria-busy={readingImage}>
        <label className="pill-camera" aria-label={tutoring ? "拍草稿，让老师帮你找错" : "拍题"}>
          📷
          <CameraInput disabled={locked} onFile={handleImage} />
        </label>
        <textarea
          id={COMPOSER_INPUT_ID}
          aria-label="题目或追问"
          aria-describedby="composer-hint"
          rows={1}
          maxLength={2000}
          value={input}
          enterKeyHint="send"
          placeholder={draftImage ? "补充说明（选填）" : tutoring ? "继续追问，也可粘贴图片…" : "输入题目，或粘贴图片…"}
          onChange={(e) => setInput(e.target.value)}
          onPaste={handlePaste}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submitTyped();
            }
          }}
        />
        <button
          className="pill-send"
          onClick={submitTyped}
          disabled={locked || (!input.trim() && !draftImage)}
          aria-label="发送"
        >
          ↑
        </button>
      </div>
      <p id="composer-hint" className="composer-hint" role="status">
        {readingImage ? "正在读取图片…" : "支持粘贴图片，每条消息一张"}
      </p>
    </footer>
  );
}
