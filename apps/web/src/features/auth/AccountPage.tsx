"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { AuthShell, Feedback, formatDate, passwordHint, passwordPattern, useAuthSession } from "./AuthShell";
import { AuthApiError, authApi, errorText } from "./api";

export function AccountPage() {
  const { session, setSession, loading, error: loadError, reload } = useAuthSession();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const credentials = { username: String(data.get("username")).trim(), password: String(data.get("password")) };
    if (mode === "register" && credentials.password !== data.get("confirmation")) {
      setError("两次输入的密码不一致，请重新输入。");
      return;
    }
    setBusy(true); setError(""); setNotice("");
    try {
      const result = mode === "login" ? await authApi.login(credentials) : await authApi.register({ ...credentials, displayName: String(data.get("displayName")).trim() });
      form.reset();
      setSession(result);
      setNotice(mode === "login" ? "登录成功。" : "账户已创建。请妥善保管密码。");
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    if (data.get("newPassword") !== data.get("confirmation")) { setError("两次输入的新密码不一致。"); return; }
    setBusy(true); setError(""); setNotice("");
    try {
      await authApi.password({ currentPassword: String(data.get("currentPassword")), newPassword: String(data.get("newPassword")) });
      form.reset(); setSession(null); setMode("login");
      setNotice("密码已修改，所有设备上的登录均已退出。请使用新密码登录。");
    } catch (failure) {
      setError(errorText(failure));
      if (failure instanceof AuthApiError && failure.code === "UNAUTHENTICATED") setSession(null);
    } finally { setBusy(false); }
  }

  async function sessionAction(action: "refresh" | "logout") {
    setBusy(true); setError(""); setNotice("");
    try {
      if (action === "refresh") { setSession(await authApi.refresh()); setNotice("登录有效期已更新。"); }
      else { await authApi.logout(); setSession(null); setNotice("已退出登录。重新登录后可继续对话并查看历史记录。"); }
    } catch (failure) {
      setError(errorText(failure));
      if (failure instanceof AuthApiError && failure.status === 401) setSession(null);
    } finally { setBusy(false); }
  }

  return <AuthShell title={session ? "我的账户" : "让学习安心继续"} subtitle={session ? "查看账户信息，管理你的登录与密码。" : "登录或创建账户后开始对话，学习记录会自动保存到账户。"}>
    <Feedback error={error || loadError} notice={notice} />
    {loading ? <p className="auth-card" role="status">正在读取账户信息…</p> : loadError ? <div className="auth-card"><p>暂时无法确认登录状态。</p><button className="auth-button" onClick={() => void reload()}>重新加载</button></div> : !session ? <section className="auth-card">
      <div className="auth-tabs" aria-label="登录方式">{(["login", "register"] as const).map((value) => <button key={value} aria-pressed={mode === value} disabled={busy} onClick={() => { setMode(value); setError(""); setNotice(""); }}>{value === "login" ? "登录" : "创建账户"}</button>)}</div>
      <form key={mode} className="auth-form" onSubmit={authenticate}>
        <fieldset disabled={busy}>
          <label>用户名<input name="username" required autoComplete="username" autoCapitalize="none" spellCheck={false} /></label>
          {mode === "register" && <label>显示名称<input name="displayName" required autoComplete="nickname" /></label>}
          <label>密码<input name="password" type="password" required minLength={mode === "register" ? 12 : undefined} maxLength={128} pattern={mode === "register" ? passwordPattern : undefined} aria-describedby={mode === "register" ? "register-password-hint" : undefined} autoComplete={mode === "register" ? "new-password" : "current-password"} /></label>
          {mode === "register" && <><p className="auth-hint" id="register-password-hint">{passwordHint}</p><label>确认密码<input name="confirmation" type="password" required minLength={12} maxLength={128} autoComplete="new-password" /></label></>}
          <button className="auth-button auth-primary" type="submit">{busy ? "正在处理…" : mode === "login" ? "登录" : "创建账户并登录"}</button>
        </fieldset>
      </form>
      <p className="auth-hint">连续 5 次密码错误会锁定账户。忘记密码、账户锁定或密码过期时，请联系管理员处理。</p>
    </section> : <div className="auth-account-grid">
      <section className="auth-card auth-profile"><div className="auth-card-heading"><h2>账户资料</h2><span className="auth-badge">已登录</span></div>
        <p className="auth-display-name">{session.user.displayName}</p><p className="auth-hint">@{session.user.username}</p>
        <dl className="auth-ledger"><div><dt>角色</dt><dd>{session.user.roles.map((role) => role.name).join("、") || "无"}</dd></div><div><dt>创建时间</dt><dd>{formatDate(session.user.createdAt)}</dd></div><div><dt>上次登录</dt><dd>{formatDate(session.user.lastLoginAt)}</dd></div><div><dt>密码到期</dt><dd>{formatDate(session.user.passwordExpiresAt)}</dd></div><div><dt>登录有效至</dt><dd>{formatDate(session.expiresAt)}</dd></div></dl>
        {session.user.passwordExpiring && <p className="auth-feedback auth-warning" role="status">密码将在 15 天内到期，请及时修改，避免影响登录。</p>}
        <div className="auth-actions"><button className="auth-button" disabled={busy} onClick={() => void sessionAction("refresh")}>延长登录</button><button className="auth-button auth-danger" disabled={busy} onClick={() => void sessionAction("logout")}>{busy ? "正在处理…" : "退出登录"}</button>{session.user.roles.some((role) => role.name === "administrator") && <Link className="auth-button" href="/admin">进入管理后台</Link>}</div>
      </section>
      <section className="auth-card"><h2>修改密码</h2><p className="auth-hint" id="change-password-hint">{passwordHint} 修改后需重新登录。</p><form className="auth-form" onSubmit={changePassword}><fieldset disabled={busy}>
        <label>当前密码<input name="currentPassword" type="password" required maxLength={128} autoComplete="current-password" /></label>
        <label>新密码<input name="newPassword" type="password" required minLength={12} maxLength={128} pattern={passwordPattern} autoComplete="new-password" aria-describedby="change-password-hint" /></label>
        <label>确认新密码<input name="confirmation" type="password" required minLength={12} maxLength={128} autoComplete="new-password" /></label>
        <button className="auth-button auth-primary" type="submit">{busy ? "正在处理…" : "修改密码并退出"}</button>
      </fieldset></form></section>
    </div>}
  </AuthShell>;
}
