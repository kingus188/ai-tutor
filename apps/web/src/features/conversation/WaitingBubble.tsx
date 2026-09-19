"use client";

import { useEffect, useState } from "react";
import type { WaitStage } from "./entries";

interface WaitingBubbleProps {
  stage: WaitStage;
  onCancel?: () => void;
}

// 按已等待的秒数切换提示，让学生知道还在处理、大概要等多久。
// 实测图形题：识别约 20 秒，解题约 1 分钟；老师回复通常几秒
const STEPS: Record<WaitStage, { from: number; text: string }[]> = {
  recognizing: [
    { from: 0, text: "正在看题" },
    { from: 8, text: "正在识别题目和图形条件" },
    { from: 20, text: "图比较复杂，还在仔细看" },
  ],
  solving: [
    { from: 0, text: "老师正在解这道题，你可以先读一读题目" },
    { from: 20, text: "这道题比较复杂，老师正在仔细算" },
    { from: 45, text: "复杂的题可能要一分多钟，再等等" },
  ],
  replying: [
    { from: 0, text: "思考中" },
    { from: 10, text: "老师在仔细想，稍等一下" },
  ],
};

// 等这么久之后才显示取消，避免学生在正常速度下误点
const SHOW_CANCEL_AFTER_SECONDS = 10;
// 超过这个时长才显示秒数，短暂等待不需要
const SHOW_ELAPSED_AFTER_SECONDS = 5;

function stepText(steps: { from: number; text: string }[], seconds: number): string {
  return steps.filter((s) => seconds >= s.from).at(-1)!.text;
}

export function WaitingBubble({ stage, onCancel }: WaitingBubbleProps) {
  const [seconds, setSeconds] = useState(0);

  useEffect(() => {
    const startedAt = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);

  const steps = STEPS[stage];

  return (
    <div className="waiting">
      <span className="typing">{stepText(steps, seconds)}</span>
      {seconds >= SHOW_ELAPSED_AFTER_SECONDS && <span className="waiting-elapsed">已等待 {seconds} 秒</span>}
      {onCancel && seconds >= SHOW_CANCEL_AFTER_SECONDS && (
        <button className="text-button" onClick={onCancel}>
          不等了，重新提问
        </button>
      )}
    </div>
  );
}
