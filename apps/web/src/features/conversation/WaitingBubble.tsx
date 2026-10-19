"use client";

import { useEffect, useState } from "react";
import type { WaitStage } from "./entries";

interface WaitingBubbleProps {
  stage: WaitStage;
  onCancel?: () => void;
}

export function WaitingBubble({ onCancel }: WaitingBubbleProps) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const startedAt = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div className="waiting">
      <span className="typing">{seconds >= 10 ? "正在仔细解答，请稍等" : "正在解答"}</span>
      {seconds >= 5 && <span className="waiting-elapsed">已等待 {seconds} 秒</span>}
      {onCancel && <button className="text-button" onClick={onCancel}>停止生成</button>}
    </div>
  );
}
