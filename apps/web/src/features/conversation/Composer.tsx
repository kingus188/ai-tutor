"use client";

import { type ChatMessage } from "@ai-tutor/shared";
import { type ClipboardEvent, useRef, useState } from "react";
import { compressImage } from "@/shared/lib/compress-image";
import { CameraInput } from "@/shared/ui/CameraInput";
import { ConversationIcon } from "./ConversationIcon";
import { availableQuestionLength, composeFollowUp } from "./follow-up";
import type { FollowUpContext } from "./lesson-markdown";

export const COMPOSER_INPUT_ID = "composer-input";

interface ComposerProps {
  tutoring: boolean;
  busy: boolean;
  error: string;
  context: FollowUpContext | null;
  onClearContext: () => void;
  onReply: (message: ChatMessage) => Promise<boolean>;
}

export function Composer({ tutoring, busy, error, context, onClearContext, onReply }: ComposerProps) {
  const [input, setInput] = useState("");
  const [draftImage, setDraftImage] = useState<string | null>(null);
  const [imageError, setImageError] = useState("");
  const [readingImage, setReadingImage] = useState(false);
  const imageReadPending = useRef(false);
  const locked = busy || readingImage;
  const inputLimit = availableQuestionLength(context);
  const overLimit = input.length > inputLimit;
  const canSend = !locked && !overLimit && Boolean(input.trim() || draftImage || context);

  async function reply(content: string) {
    const text = composeFollowUp(content, context) || (draftImage && !tutoring ? "请解答图片中的题目。" : "");
    if (!text && !draftImage) return;
    const message: ChatMessage = draftImage ? { role: "user", content: text, image: draftImage } : { role: "user", content: text };
    setInput("");
    setDraftImage(null);
    if (await onReply(message)) {
      onClearContext();
    } else {
      // 失败时保留引用，并还原学生的文字和图片。
      setInput((draft) => draft ? `${content}\n${draft}` : content);
      if (message.image) setDraftImage(message.image);
    }
  }

  function submitTyped() {
    if (!canSend || imageReadPending.current) return;
    void reply(input);
  }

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
  return <footer className="composer">
    {shownError && <p className="error" role="alert">{shownError}</p>}
    {context && <div className="follow-up-context"><ConversationIcon name="question" width={17} height={17} />
      <div><span>正在追问</span><strong>{context.label}</strong></div>
      <button className="icon-button" disabled={locked} onClick={onClearContext} aria-label="取消步骤追问"><ConversationIcon name="close" width={17} height={17} /></button>
    </div>}
    {draftImage && <div className="draft"><img src={draftImage} alt="待发送的图片" />
      <button className="draft-remove" onClick={() => setDraftImage(null)} disabled={locked} aria-label="移除图片"><ConversationIcon name="close" width={16} height={16} /></button>
    </div>}
    <div className="composer-input" aria-busy={readingImage}>
      <label className="composer-camera" title={tutoring ? "拍照补充草稿" : "拍照提问"}>
        <ConversationIcon name="camera" />
        <CameraInput disabled={locked} onFile={handleImage} />
        <span className="visually-hidden">{tutoring ? "拍照补充草稿" : "拍照提问"}</span>
      </label>
      <textarea id={COMPOSER_INPUT_ID} aria-label="题目或追问" aria-describedby="composer-hint" rows={1}
        maxLength={inputLimit} value={input} enterKeyHint="send"
        placeholder={context ? "这一步哪里没明白？" : draftImage ? "补充说明（选填）" : tutoring ? "哪里没看懂？问问老师…" : "输入题目，或粘贴图片…"}
        onChange={(event) => setInput(event.target.value)} onPaste={handlePaste}
        onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submitTyped(); } }} />
      <button className="composer-send" onClick={submitTyped} disabled={!canSend} aria-label={busy ? "老师正在回答" : "发送"}><ConversationIcon name="send" /></button>
    </div>
    <p id="composer-hint" className={`composer-hint${overLimit ? " composer-limit" : ""}`} role="status">
      {overLimit ? `已附上步骤引用，请再删减 ${input.length - inputLimit} 字后发送` : readingImage ? "正在读取图片…" : busy ? "老师正在讲解，你可以先写下问题" : context ? "已附上这一步，直接发送或补充问题" : "支持文字、拍照与粘贴图片"}
    </p>
  </footer>;
}
