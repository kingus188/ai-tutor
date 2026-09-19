"use client";

import { type ChatMessage, TUTOR_COMMANDS } from "@ai-tutor/shared";
import { useState } from "react";
import type { ProblemInput } from "@/shared/api/client";
import { compressImage } from "@/shared/lib/compress-image";
import { CameraInput } from "@/shared/ui/CameraInput";

export const COMPOSER_INPUT_ID = "composer-input";
const HINT_MESSAGE = "我有点卡住了，给我一点提示。";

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

  async function reply(content: string, typed: boolean) {
    const text = content.trim();
    if (!text && !draftImage) return;
    const message: ChatMessage = draftImage ? { role: "user", content: text, image: draftImage } : { role: "user", content: text };
    if (typed) setInput("");
    setDraftImage(null);
    // 发送失败时把学生输入的内容还回去，可以直接重发
    if (!(await onReply(message))) {
      if (typed) setInput(content);
      if (message.image) setDraftImage(message.image);
    }
  }

  function submitTyped() {
    if (busy) return;
    if (tutoring) {
      reply(input, true);
    } else if (input.trim()) {
      onAsk({ text: input.trim() });
      setInput("");
    }
  }

  // 做题中拍的是草稿，先预览再发送；还没有题目时拍的就是题目，直接提交
  async function handlePhoto(file: File) {
    setImageError("");
    try {
      const image = await compressImage(file);
      if (tutoring) setDraftImage(image);
      else onAsk({ image });
    } catch {
      setImageError("图片读取失败，请换一张");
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
          <img src={draftImage} alt="待发送的草稿" />
          <button className="draft-remove" onClick={() => setDraftImage(null)} aria-label="移除草稿图片">
            ×
          </button>
        </div>
      )}
      {tutoring && (
        <div className="chips">
          <button className="chip" onClick={() => reply(HINT_MESSAGE, false)} disabled={busy}>
            💡 给点提示
          </button>
          <button className="chip" onClick={() => reply(TUTOR_COMMANDS.fullSolution, false)} disabled={busy}>
            📖 查看完整解答
          </button>
          <button className="chip" onClick={onNewProblem} disabled={busy}>
            ➕ 换一道题
          </button>
        </div>
      )}
      <div className="input-pill">
        <label className="pill-camera" aria-label={tutoring ? "拍草稿，让老师帮你找错" : "拍题"}>
          📷
          <CameraInput disabled={busy} onFile={handlePhoto} />
        </label>
        <textarea
          id={COMPOSER_INPUT_ID}
          rows={1}
          maxLength={2000}
          value={input}
          enterKeyHint="send"
          placeholder={tutoring ? (draftImage ? "说说卡在哪（选填）" : "写下或说出你的想法") : "打字或语音输入题目…"}
          onChange={(e) => setInput(e.target.value)}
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
          disabled={busy || (!input.trim() && !draftImage)}
          aria-label="发送"
        >
          ↑
        </button>
      </div>
    </footer>
  );
}
