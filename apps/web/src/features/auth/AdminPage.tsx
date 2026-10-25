"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { AuthRole, AuthUser, AuthUserPage } from "@ai-tutor/shared";
import { AuthShell, Feedback, formatDate, passwordHint, passwordPattern, useAuthSession } from "./AuthShell";
import { AuthApiError, authApi, errorText } from "./api";
import { LlmModelsPanel } from "./LlmModelsPanel";
import { LlmUsagePanel } from "./LlmUsagePanel";

export function AdminPage() {
  const { session, setSession, loading: sessionLoading, error: sessionError, reload } = useAuthSession();
  const [tab, setTab] = useState<"users" | "roles" | "models" | "usage">("users");
  const [roles, setRoles] = useState<AuthRole[]>([]);
  const [users, setUsers] = useState<AuthUserPage | null>(null);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");
  const [denied, setDenied] = useState(false);
  const [userEditor, setUserEditor] = useState<AuthUser | "new" | null>(null);
  const [roleEditor, setRoleEditor] = useState<AuthRole | "new" | null>(null);
  const [resetUser, setResetUser] = useState<AuthUser | null>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const administrator = session?.user.roles.some((role) => role.name === "administrator") ?? false;
  const panelAuthFailure = useCallback((status: 401 | 403) => { if (status === 401) setSession(null); else setDenied(true); }, [setSession]);

  useEffect(() => {
    if (!administrator) return;
    const controller = new AbortController();
    setLoading(true); setLoadError("");
    Promise.all([authApi.users(search, page, controller.signal), authApi.roles(controller.signal)])
      .then(([result, nextRoles]) => {
        if (controller.signal.aborted) return;
        if (result.items.length === 0 && page > 1 && result.total > 0) { setPage(Math.max(1, Math.ceil(result.total / result.pageSize))); return; }
        if (result.total === 0 && page !== 1) { setPage(1); return; }
        setUsers(result); setRoles(nextRoles);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(errorText(failure));
        if (failure instanceof AuthApiError && failure.status === 401) setSession(null);
        if (failure instanceof AuthApiError && failure.status === 403) setDenied(true);
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [administrator, page, search, revision, setSession]);

  useEffect(() => {
    if (userEditor || roleEditor || resetUser) editorRef.current?.focus();
  }, [userEditor, roleEditor, resetUser]);

  async function mutate(action: () => Promise<unknown>, message: string) {
    setBusy(true); setError(""); setNotice("");
    try {
      await action();
      setNotice(message); setUserEditor(null); setRoleEditor(null); setResetUser(null);
      setRevision((value) => value + 1);
    } catch (failure) {
      setError(errorText(failure));
      if (failure instanceof AuthApiError && failure.status === 401) setSession(null);
      if (failure instanceof AuthApiError && failure.status === 403) setDenied(true);
    } finally { setBusy(false); }
  }

  function saveUser(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!userEditor) return;
    const data = new FormData(event.currentTarget);
    const body = { displayName: String(data.get("displayName")).trim(), roleIds: data.getAll("roleIds").map(String) };
    const editing = userEditor;
    void mutate(() => editing === "new"
      ? authApi.createUser({ ...body, username: String(data.get("username")).trim(), password: String(data.get("password")) })
      : authApi.updateUser(editing.id, { ...body, disabled: data.get("disabled") === "on" }), editing === "new" ? "用户已创建。" : "用户资料已保存。");
  }

  function saveRole(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!roleEditor) return;
    const data = new FormData(event.currentTarget);
    const body = { name: String(data.get("name")).trim(), description: String(data.get("description")).trim() };
    const editing = roleEditor;
    void mutate(() => editing === "new" ? authApi.createRole(body) : authApi.updateRole(editing.id, body), "角色已保存。");
  }

  function openEditor(kind: "user" | "role" | "reset", value: AuthUser | AuthRole | "new") {
    setError(""); setNotice(""); setUserEditor(null); setRoleEditor(null); setResetUser(null);
    if (kind === "user") setUserEditor(value as AuthUser | "new");
    if (kind === "role") setRoleEditor(value as AuthRole | "new");
    if (kind === "reset") setResetUser(value as AuthUser);
  }

  const ownEditor = userEditor !== null && userEditor !== "new" && userEditor.id === session?.user.id;
  const editingUser = userEditor !== "new" ? userEditor : null;
  const editingRole = roleEditor !== "new" ? roleEditor : null;

  return <AuthShell admin title="管理后台" subtitle="管理用户、角色与账户安全，配置模型并查看运行数据。">
    <Feedback error={error || sessionError || loadError} notice={notice} />
    {busy && <p className="auth-feedback" role="status">正在处理，请勿重复操作…</p>}
    {sessionLoading ? <p className="auth-card" role="status">正在确认管理权限…</p> : sessionError ? <div className="auth-card"><p>无法读取当前账户。</p><button className="auth-button" onClick={() => void reload()}>重新加载</button></div> : !session ? <section className="auth-card"><h2>请先登录</h2><p>管理后台仅对管理员开放。登录后可返回此页。</p><Link className="auth-button auth-primary" href="/account">前往登录</Link></section> : !administrator || denied ? <section className="auth-card"><h2>没有管理权限</h2><p>此账户无法管理用户与角色。如需访问，请联系管理员。</p><Link className="auth-button" href="/account">返回我的账户</Link></section> : <>
      <div className="auth-workspace-bar"><div className="auth-tabs" aria-label="管理内容"><button aria-pressed={tab === "users"} disabled={busy} onClick={() => { setTab("users"); setRoleEditor(null); }}>用户管理</button><button aria-pressed={tab === "roles"} disabled={busy} onClick={() => { setTab("roles"); setUserEditor(null); setResetUser(null); }}>角色管理</button><button aria-pressed={tab === "models"} disabled={busy} onClick={() => { setTab("models"); setUserEditor(null); setRoleEditor(null); setResetUser(null); }}>模型配置</button><button aria-pressed={tab === "usage"} disabled={busy} onClick={() => { setTab("usage"); setUserEditor(null); setRoleEditor(null); setResetUser(null); }}>运行数据</button></div><span className="auth-hint">当前管理员：{session.user.displayName}</span></div>
      {tab === "models" ? <LlmModelsPanel onAuthFailure={panelAuthFailure} /> : tab === "usage" ? <LlmUsagePanel onAuthFailure={panelAuthFailure} /> : tab === "users" ? <section className="auth-card">
        <div className="auth-card-heading"><h2>用户目录</h2><button className="auth-button auth-primary" disabled={busy || loading || !!loadError} onClick={() => openEditor("user", "new")}>创建用户</button></div>
        <form className="auth-search" onSubmit={(event) => { event.preventDefault(); setSearch(query.trim()); setPage(1); setRevision((value) => value + 1); }}><label htmlFor="user-search">搜索用户</label><input id="user-search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="用户名或显示名称" type="search" /><button className="auth-button" disabled={busy || loading} type="submit">搜索</button></form>
        {loading ? <p role="status">正在加载用户…</p> : loadError ? <button className="auth-button" onClick={() => setRevision((value) => value + 1)}>重新加载</button> : users && <>
          <div className="auth-table-wrap"><table className="auth-table"><caption className="auth-sr-only">用户目录，共 {users.total} 位用户</caption><thead><tr><th scope="col">用户</th><th scope="col">角色</th><th scope="col">安全状态</th><th scope="col">上次登录</th><th scope="col">操作</th></tr></thead><tbody>{users.items.map((user) => {
            const own = user.id === session.user.id;
            const idle = !!user.lastLoginAt && Date.now() - new Date(user.lastLoginAt).getTime() >= 90 * 86400000;
            return <tr key={user.id}><th scope="row"><strong>{user.displayName}</strong><span className="auth-hint auth-block">@{user.username}{own ? " · 当前账户" : ""}</span></th><td><div className="auth-badges">{user.roles.map((role) => <span className="auth-badge" key={role.id}>{role.name}</span>)}</div></td><td><span className={`auth-badge${user.disabled || user.failureCount >= 5 || idle ? " auth-badge-warning" : ""}`}>{user.disabled ? "已停用" : user.failureCount >= 5 || idle ? "已锁定" : "正常"}</span>{user.failureCount > 0 && <span className="auth-hint auth-block">密码错误 {user.failureCount} 次</span>}<span className="auth-hint auth-block">密码到期：{formatDate(user.passwordExpiresAt)}</span></td><td>{formatDate(user.lastLoginAt)}</td><td><div className="auth-row-actions">
              <button disabled={busy} onClick={() => openEditor("user", user)}>编辑</button>
              <button disabled={busy} onClick={() => openEditor("reset", user)}>重置密码</button>
              <button disabled={busy} onClick={() => { if (window.confirm(`确认解锁“${user.username}”？`)) void mutate(() => authApi.unlock(user.id), "账户已解锁。"); }}>解锁</button>
              <button disabled={busy || own} title={own ? "不能停用当前账户" : undefined} onClick={() => { if (window.confirm(`确认${user.disabled ? "启用" : "停用"}“${user.username}”？`)) void mutate(() => authApi.updateUser(user.id, { displayName: user.displayName, roleIds: user.roles.map((role) => role.id), disabled: !user.disabled }), user.disabled ? "账户已启用。" : "账户已停用。"); }}>{user.disabled ? "启用" : "停用"}</button>
              <button className="auth-danger" disabled={busy || own} title={own ? "不能删除当前账户" : undefined} onClick={() => { if (window.confirm(`永久删除用户“${user.username}”？此操作无法撤销。`)) void mutate(() => authApi.deleteUser(user.id), "用户已删除。"); }}>删除</button>
            </div></td></tr>;
          })}</tbody></table></div>
          {users.items.length === 0 && <p className="auth-empty">{search ? "没有匹配的用户，请尝试其他名称。" : "暂无用户。"}</p>}
          <nav className="auth-pagination" aria-label="用户分页"><span>共 {users.total} 人 · 第 {users.page} / {Math.max(1, Math.ceil(users.total / users.pageSize))} 页</span><div className="auth-actions"><button className="auth-button" disabled={busy || page <= 1} onClick={() => setPage((value) => value - 1)}>上一页</button><button className="auth-button" disabled={busy || page * users.pageSize >= users.total} onClick={() => setPage((value) => value + 1)}>下一页</button></div></nav>
        </>}
      </section> : <section className="auth-card"><div className="auth-card-heading"><h2>角色目录</h2><button className="auth-button auth-primary" disabled={busy || loading || !!loadError} onClick={() => openEditor("role", "new")}>创建角色</button></div><p className="auth-hint">administrator 拥有管理权限，user 用于普通用户。内置角色不可修改或删除；已有用户使用的角色不能删除。</p>
        {loading ? <p role="status">正在加载角色…</p> : loadError ? <button className="auth-button" onClick={() => setRevision((value) => value + 1)}>重新加载</button> : <div className="auth-role-list">{roles.map((role) => { const reserved = role.name === "administrator" || role.name === "user"; return <article className="auth-role" key={role.id}><div><h3>{role.name}{reserved && <span className="auth-badge">内置</span>}</h3><p>{role.description || "暂无说明"}</p></div><div className="auth-actions"><button className="auth-button" disabled={busy || reserved} onClick={() => openEditor("role", role)}>编辑</button><button className="auth-button auth-danger" disabled={busy || reserved} onClick={() => { if (window.confirm(`删除角色“${role.name}”？`)) void mutate(() => authApi.deleteRole(role.id), "角色已删除。"); }}>删除</button></div></article>; })}{roles.length === 0 && <p className="auth-empty">暂无角色，请创建角色。</p>}</div>}
      </section>}
      {(userEditor || roleEditor || resetUser) && <div className="auth-editor auth-card" ref={editorRef} tabIndex={-1}>
        <div className="auth-card-heading"><h2>{userEditor ? userEditor === "new" ? "创建用户" : `编辑用户 · ${userEditor.username}` : roleEditor ? roleEditor === "new" ? "创建角色" : `编辑角色 · ${roleEditor.name}` : `重置密码 · ${resetUser?.username}`}</h2><button className="auth-button" disabled={busy} onClick={() => { setUserEditor(null); setRoleEditor(null); setResetUser(null); }}>取消</button></div>
        {userEditor && <form key={editingUser?.id ?? "new-user"} className="auth-form" onSubmit={saveUser}><fieldset disabled={busy}>
          {userEditor === "new" && <label>用户名<input name="username" required autoComplete="off" autoCapitalize="none" spellCheck={false} /></label>}
          <label>显示名称<input name="displayName" required defaultValue={editingUser?.displayName ?? ""} /></label>
          {userEditor === "new" && <><label>初始密码<input name="password" type="password" required minLength={12} maxLength={128} pattern={passwordPattern} autoComplete="new-password" aria-describedby="create-password-hint" /></label><p id="create-password-hint" className="auth-hint">{passwordHint}</p></>}
          <fieldset className="auth-role-picker"><legend>分配角色</legend>{roles.map((role) => <label className="auth-checkbox" key={role.id}><input type="checkbox" name="roleIds" value={role.id} defaultChecked={editingUser ? editingUser.roles.some((assigned) => assigned.id === role.id) : role.name === "user"} disabled={ownEditor && role.name === "administrator"} />{role.name}{ownEditor && role.name === "administrator" && <input type="hidden" name="roleIds" value={role.id} />}</label>)}</fieldset>
          {editingUser && <label className="auth-checkbox"><input type="checkbox" name="disabled" defaultChecked={editingUser.disabled} disabled={ownEditor} />停用此账户</label>}
          {ownEditor && <p className="auth-hint">不能停用自己或移除自己的管理员角色。</p>}
          <button type="submit" className="auth-button auth-primary">{busy ? "正在保存…" : userEditor === "new" ? "创建用户" : "保存用户"}</button>
        </fieldset></form>}
        {roleEditor && <form key={editingRole?.id ?? "new-role"} className="auth-form" onSubmit={saveRole}><fieldset disabled={busy}><label>角色名称<input name="name" required defaultValue={editingRole?.name ?? ""} /></label><label>角色说明<textarea name="description" rows={3} defaultValue={editingRole?.description ?? ""} /></label><button type="submit" className="auth-button auth-primary">{busy ? "正在保存…" : "保存角色"}</button></fieldset></form>}
        {resetUser && <form key={resetUser.id} className="auth-form" onSubmit={(event) => { event.preventDefault(); const data = new FormData(event.currentTarget); if (data.get("password") !== data.get("confirmation")) { setError("两次输入的密码不一致。"); return; } const target = resetUser; if (window.confirm(`重置“${target.username}”的密码？该用户的所有登录会失效。`)) void mutate(async () => { await authApi.resetPassword(target.id, String(data.get("password"))); if (target.id === session.user.id) setSession(null); }, "密码已重置，所有现有登录已失效。请通过安全渠道告知用户新密码。"); }}><p id="reset-password-hint" className="auth-hint">{passwordHint} 重置会退出该用户所有设备上的登录。</p><fieldset disabled={busy}><label>新密码<input name="password" type="password" required minLength={12} maxLength={128} pattern={passwordPattern} autoComplete="new-password" aria-describedby="reset-password-hint" /></label><label>确认新密码<input name="confirmation" type="password" required minLength={12} maxLength={128} autoComplete="new-password" /></label><button type="submit" className="auth-button auth-primary">{busy ? "正在重置…" : "重置密码"}</button></fieldset></form>}
      </div>}
    </>}
  </AuthShell>;
}
