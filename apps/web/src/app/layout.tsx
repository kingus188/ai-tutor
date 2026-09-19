import type { Metadata, Viewport } from "next";
import "katex/dist/katex.min.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "小智老师 · AI 学习辅导",
  // 添加到主屏幕后以全屏 App 形式打开
  appleWebApp: { capable: true, title: "小智老师", statusBarStyle: "default" },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // 铺满刘海屏，配合 CSS 里的 safe-area-inset 留出安全区
  viewportFit: "cover",
  // 安卓弹出键盘时缩小页面高度，底部输入栏跟着上移，不被键盘挡住
  interactiveWidget: "resizes-content",
  themeColor: "#e6efff",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
