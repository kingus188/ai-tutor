import Link from "next/link";
import type { ProblemInput } from "@/shared/api/client";
import { compressImage } from "@/shared/lib/compress-image";
import { CameraInput } from "@/shared/ui/CameraInput";
import { COMPOSER_INPUT_ID } from "./Composer";

interface WelcomeProps {
  busy: boolean;
  onAsk: (input: ProblemInput) => void;
  onImageError: (message: string) => void;
}

// 点一下就能体验的示例题，覆盖文理科
const SUGGESTIONS = [
  { subject: "数学", text: "解方程：x/2 + 3 = 7" },
  { subject: "物理", text: "物体从静止开始自由下落，2 秒末的速度是多少？（g 取 10 m/s²）" },
  { subject: "语文", text: "“春风又绿江南岸”中的“绿”字好在哪里？" },
  { subject: "英语", text: "用 since 或 for 填空：I have lived here ___ 2020." },
];

export function Welcome({ busy, onAsk, onImageError }: WelcomeProps) {
  async function askWithImage(file: File) {
    try {
      onAsk({ image: await compressImage(file) });
    } catch {
      onImageError("图片读取失败，请换一张");
    }
  }

  return (
    <div className="welcome">
      <section className="hero">
        <div className="hero-text">
          <p className="hero-eyebrow">今天，弄懂一道题</p>
          <h2>不会的题，<br />一起弄明白。</h2>
          <p>拍下题目，讲清思路和每一步。</p>
        </div>
        <img className="hero-mascot" src={`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/mascot.webp`} alt="" width={132} height={139} />
      </section>

      <section className="panel" aria-labelledby="tutoring-title">
        <div className="panel-title">
          <h3 id="tutoring-title">开始解题</h3>
          <span>初中九门学科</span>
        </div>
        <div className="feature-grid">
          <label className="feature feature-main">
            <CameraInput disabled={busy} onFile={askWithImage} />
            <span className="camera-mark" aria-hidden="true">
              <svg viewBox="0 0 32 32" width="32" height="32" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path d="M4 10h6l2-4h8l2 4h6v16H4z" strokeLinejoin="round" />
                <circle cx="16" cy="18" r="5" />
              </svg>
            </span>
            <span className="feature-copy"><strong>拍题解答</strong><span className="feature-desc">拍下题目，获取详细讲解</span></span>
            <span className="feature-arrow" aria-hidden="true">↗</span>
          </label>
          <label className="feature feature-album">
            <CameraInput camera={false} disabled={busy} onFile={askWithImage} />
            <strong>相册选题</strong>
            <span className="feature-desc">从已有照片中选择</span>
          </label>
          {/* 语音输入交给手机输入法自带的麦克风：点这里弹出键盘即可 */}
          <button className="feature feature-type" onClick={() => document.getElementById(COMPOSER_INPUT_ID)?.focus()}>
            <strong>语音 / 打字</strong>
            <span className="feature-desc">也可用输入法语音输入</span>
          </button>
        </div>
      </section>

      <Link className="learning-entry" href="/learning">
        <span className="learning-symbol" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.7">
            <path d="M3 5.5C6 4 9 4 12 6c3-2 6-2 9-.5v14c-3-1.5-6-1.5-9 .5-3-2-6-2-9-.5z" strokeLinejoin="round" />
            <path d="M12 6v14" />
          </svg>
        </span>
        <span className="learning-copy"><strong>我的学习空间</strong><span>错题、作业、词汇与学习记录</span></span>
        <span className="learning-arrow" aria-hidden="true">→</span>
      </Link>

      <section className="suggestions">
        <h3 className="section-label">没有题目？试试这样问</h3>
        {SUGGESTIONS.map((s) => (
          <button key={s.text} className="suggestion" disabled={busy} onClick={() => onAsk({ text: s.text })}>
            <span className="suggestion-tag">{s.subject}</span>
            <span className="suggestion-text">{s.text}</span><span className="suggestion-arrow" aria-hidden="true">↗</span>
          </button>
        ))}
      </section>
    </div>
  );
}
