"use client";

import { useEffect, useState } from "react";

interface WaitingBubbleProps {
  // solving：识别并解题，复杂图形题可能要一两分钟；replying：等老师回复，通常几秒
  stage: "solving" | "replying";
  onCancel?: () => void;
}

// 按已等待的秒数切换提示，让学生知道还在处理、大概要等多久
const SOLVING_STEPS = [
  { from: 0, text: "正在看题" },
  { from: 8, text: "正在识别题目和图形条件" },
  { from: 20, text: "这道题比较复杂，老师正在仔细算" },
  { from: 45, text: "图形题可能要一两分钟，再等等" },
];

const REPLYING_STEPS = [
  { from: 0, text: "思考中" },
  { from: 10, text: "老师在仔细想，稍等一下" },
];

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

  const steps = stage === "solving" ? SOLVING_STEPS : REPLYING_STEPS;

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
