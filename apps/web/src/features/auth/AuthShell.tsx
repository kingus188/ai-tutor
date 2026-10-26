"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { AuthSession } from "@ai-tutor/shared";
import { AuthApiError, authApi, errorText } from "./api";
import "./auth.css";

export const passwordHint = "12–128 个字符，包含大写字母、小写字母、数字和符号；不能与最近 3 次密码相同。";
export const passwordPattern = "(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])(?=.*[^a-zA-Z0-9]).{12,128}";

export function useAuthSession() {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError("");
    try {
      setSession(await authApi.me(signal));
    } catch (failure) {
      if (signal?.aborted) return;
      setSession(null);
      if (!(failure instanceof AuthApiError && failure.status === 401)) setError(errorText(failure));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  return { session, setSession, loading, error, reload: load };
}

export function AuthShell({ title, subtitle, admin = false, children }: { title: string; subtitle: string; admin?: boolean; children: ReactNode }) {
  return <div className={`auth-shell${admin ? " auth-shell-wide" : ""}`}>
    <header className="auth-header">
      <Link className="auth-brand" href="/">小智老师<span>学习，不止于答案</span></Link>
      <nav aria-label="账户导航"><Link href="/">返回对话</Link><Link href="/learning">学习空间</Link><Link href={admin ? "/account" : "/admin"}>{admin ? "我的账户" : "管理后台"}</Link></nav>
    </header>
    <main className="auth-main"><div className="auth-heading"><p className="auth-eyebrow">{admin ? "学习空间 · 管理" : "学习空间 · 账户"}</p><h1>{title}</h1><p>{subtitle}</p></div>{children}</main>
    <footer className="auth-footer">登录后开始对话 · 学习对话自动保存到账户</footer>
  </div>;
}

export function Feedback({ error, notice }: { error?: string; notice?: string }) {
  return <>{error && <p className="auth-feedback auth-error" role="alert">{error}</p>}{notice && <p className="auth-feedback auth-success" role="status">{notice}</p>}</>;
}

export function formatDate(value: string): string {
  if (!value) return "尚无记录";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "尚无记录" : date.toLocaleString("zh-CN");
}
