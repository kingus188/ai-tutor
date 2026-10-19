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
          <h2>Hi，我是小智老师！</h2>
          <p>不会的题拍给我，详细解答并讲清每一步</p>
        </div>
        <img className="hero-mascot" src={`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/mascot.webp`} alt="" width={132} height={139} />
      </section>

      <section className="panel">
        <div className="panel-title">
          <strong>AI 辅导</strong>
          <span>初中九门学科都能问</span>
        </div>
        <div className="feature-grid">
          <label className="feature feature-main">
            <CameraInput disabled={busy} onFile={askWithImage} />
            <strong>拍题解答</strong>
            <span className="feature-desc">拍下题目，直接获得详细解答</span>
            <span className="feature-icon" aria-hidden>
              📷
            </span>
          </label>
          <label className="feature feature-album">
            <CameraInput camera={false} disabled={busy} onFile={askWithImage} />
            <strong>相册选题</strong>
            <span className="feature-desc">用已经拍好的照片</span>
            <span className="feature-icon small" aria-hidden>
              🖼️
            </span>
          </label>
          {/* 语音输入交给手机输入法自带的麦克风：点这里弹出键盘即可 */}
          <button className="feature feature-type" onClick={() => document.getElementById(COMPOSER_INPUT_ID)?.focus()}>
            <strong>语音 / 打字</strong>
            <span className="feature-desc">输入法🎤说出题目</span>
            <span className="feature-icon small" aria-hidden>
              ✏️
            </span>
          </button>
        </div>
      </section>

      <section className="suggestions">
        <div className="section-label">试试这样问</div>
        {SUGGESTIONS.map((s) => (
          <button key={s.text} className="suggestion" disabled={busy} onClick={() => onAsk({ text: s.text })}>
            <span className="suggestion-tag">{s.subject}</span>
            {s.text}
          </button>
        ))}
      </section>
    </div>
  );
}
