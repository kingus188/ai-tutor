"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { AuthShell, Feedback, useAuthSession } from "../auth/AuthShell";

const destinations = [["/learning", "学生档案"], ["/learning/staff", "教职管理"], ["/uploads", "学习图片"], ["/mistakes", "错题本"], ["/homework", "作业与打卡"], ["/vocabulary", "词汇学习"], ["/textbook-audio", "教材录音"]] as const;

export function LearningShell({ title, children }: { title: string; children: ReactNode }) {
  const { session, loading, error, reload } = useAuthSession();
  const pathname = usePathname();
  return <AuthShell title={title} subtitle="学生、老师与助教，共用一个学习空间。" admin>
    <nav className="auth-actions" aria-label="学习功能">{destinations.map(([href, label]) => <Link key={href} className="auth-button" href={href} aria-current={pathname === href ? "page" : undefined}>{label}</Link>)}</nav>
    <Feedback error={error} />
    {loading ? <p role="status">正在确认登录状态…</p> : error ? <button className="auth-button" onClick={() => void reload()}>重新加载</button> : !session ? <section className="auth-card"><h2>登录后管理学习记录</h2><p>对话解题仍可直接使用。学习档案、错题和作业需要登录。</p><Link href="/account" className="auth-button auth-primary">前往登录</Link></section> : children}
  </AuthShell>;
}
