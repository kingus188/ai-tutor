"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { LEARNING_SUBJECTS, type AuthUserPage, type LearningOverview, type LearningStudent, type LearningSubject, type LearningSubjectGrant } from "@ai-tutor/shared";
import { Feedback } from "../auth/AuthShell";
import { LearningShell } from "./LearningShell";
import { learningRequest } from "./api";

const labels: Record<LearningSubject, string> = { chinese: "语文", math: "数学", english: "英语", physics: "物理", chemistry: "化学", biology: "生物", history: "历史", geography: "地理", politics: "政治" };

function LearnerWorkspace() {
  const [overview, setOverview] = useState<LearningOverview | null>(null);
  const [accounts, setAccounts] = useState<AuthUserPage["items"]>([]);
  const [error, setError] = useState(""); const [notice, setNotice] = useState(""); const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState(""); const [editing, setEditing] = useState<LearningStudent | null>(null);
  const [name, setName] = useState(""); const [grade, setGrade] = useState(""); const [subjectIds, setSubjectIds] = useState<LearningSubject[]>([]); const [accountIds, setAccountIds] = useState<string[]>([]);
  const [grantStudent, setGrantStudent] = useState<LearningStudent | null>(null); const [grants, setGrants] = useState<LearningSubjectGrant[]>([]);
  const isAdmin = overview?.user.roles.some((r) => r.name === "administrator");
  const load = useCallback(async () => {
    const result = await learningRequest<LearningOverview>("/api/v1/learning/me"); setOverview(result);
    if (result.user.roles.some((r) => r.name === "administrator")) {
      const users: AuthUserPage["items"] = [];
      for (let page = 1; ; page++) { const batch = await learningRequest<AuthUserPage>(`/api/v1/admin/users?page=${page}&pageSize=100`); users.push(...batch.items); if (page * batch.pageSize >= batch.total) break; }
      setAccounts(users);
    }
  }, []);
  useEffect(() => { void load().catch((e: Error) => setError(e.message)); }, [load]);
  async function mutate(path: string, method: string, body: unknown) {
    setBusy(true); setError(""); setNotice("");
    try { await learningRequest(path, { method, body: JSON.stringify(body) }); await load(); setNotice("已保存"); return true; }
    catch (e) { setError(e instanceof Error ? e.message : "操作失败"); return false; }
    finally { setBusy(false); }
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    const subjectsChanged = !editing || subjectIds.length !== editing.subjects.length || subjectIds.some((s) => !editing.subjects.includes(s));
    const body = { name, grade, accountIds, ...(subjectsChanged ? { subjects: subjectIds } : {}) };
    if (await mutate(`/api/v1/learning/students${editing ? `/${editing.id}` : ""}`, editing ? "PATCH" : "POST", body)) { setEditing(null); setName(""); setGrade(""); setSubjectIds([]); setAccountIds([]); }
  }
  async function openGrants(student: LearningStudent) {
    setError(""); try { const result = await learningRequest<LearningSubjectGrant[]>(`/api/v1/learning/students/${student.id}/subjects`); setGrants(result); setGrantStudent(student); }
    catch (e) { setError(e instanceof Error ? e.message : "无法读取开放学科"); }
  }
  return <>
    <Feedback error={error} notice={notice} />
    {!overview && !error && <p role="status">正在读取学生档案…</p>}
    {error && <button className="auth-button" onClick={() => void load().catch((e: Error) => setError(e.message))}>重新加载</button>}
    {isAdmin && <section className="auth-card"><h2>{editing ? `编辑 · ${editing.name}` : "建立学生档案"}</h2><p>学生档案与登录账户分开管理。每位学生至少保留一个关联账户。</p>
      <form className="auth-form" onSubmit={(event) => void save(event)}>
        <label>学生姓名<input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>年级<input required maxLength={50} value={grade} onChange={(e) => setGrade(e.target.value)} placeholder="例如：七年级" /></label>
        <fieldset><legend>当前开放学科</legend>{LEARNING_SUBJECTS.map((subject) => <label key={subject}><input type="checkbox" checked={subjectIds.includes(subject)} onChange={(e) => setSubjectIds(e.target.checked ? [...subjectIds, subject] : subjectIds.filter((s) => s !== subject))} />{labels[subject]}</label>)}</fieldset>
        <fieldset><legend>关联登录账户（至少一个）</legend>{accounts.map((a) => <label key={a.id}><input type="checkbox" checked={accountIds.includes(a.id)} onChange={(e) => setAccountIds(e.target.checked ? [...accountIds, a.id] : accountIds.filter((id) => id !== a.id))} />{a.displayName} · {a.username}{a.disabled ? "（已停用）" : ""}</label>)}</fieldset>
        {editing && <p>仅修改姓名、年级或账户会保留学科有效期。改变开放学科将从今天起重新设置；设置具体日期请使用下方“学科有效期”。</p>}
        <div className="auth-actions"><button className="auth-button auth-primary" disabled={busy || accountIds.length === 0}>{busy ? "保存中…" : editing ? "保存档案" : "创建档案"}</button>{editing && <button type="button" className="auth-button" onClick={() => { setEditing(null); setName(""); setGrade(""); setSubjectIds([]); setAccountIds([]); }}>取消编辑</button>}</div>
      </form></section>}
    <section className="auth-card"><h2>可访问的学生</h2><label>按姓名查找<input value={filter} onChange={(e) => setFilter(e.target.value)} /></label>
      {overview?.students.length === 0 && <p>{isAdmin ? "还没有学生档案。请在上方创建。" : "尚未关联学生，请联系管理员关联账户或分配学生。"}</p>}
      {overview?.students.filter((s) => s.name.includes(filter)).map((s) => <article key={s.id} className="auth-card"><h3>{s.name} <small>{s.grade}</small></h3><p>开放学科：{s.subjects.map((subject) => labels[subject]).join("、") || "暂无"}</p>
        <p>关联账户：{s.accounts.map((a) => `${accounts.find((u) => u.id === a.userId)?.displayName ?? a.userId}${a.isDefault ? "（该账户的默认学生）" : ""}`).join("、")}</p>
        <div className="auth-actions">{s.accounts.some((a) => a.userId === overview.user.id) && <button className="auth-button" disabled={busy || s.accounts.some((a) => a.userId === overview.user.id && a.isDefault)} onClick={() => void mutate(`/api/v1/learning/students/${s.id}/default`, "PUT", {})}>设为我的默认学生</button>}
          {isAdmin && <><button className="auth-button" onClick={() => { setEditing(s); setName(s.name); setGrade(s.grade); setSubjectIds(s.subjects); setAccountIds(s.accounts.map((a) => a.userId)); }}>编辑档案与账户</button><button className="auth-button" onClick={() => void openGrants(s)}>学科有效期</button><button className="auth-button" disabled={busy} onClick={() => { if (window.confirm(`删除 ${s.name} 的档案？已有学习记录的学生不能删除。`)) void mutate(`/api/v1/learning/students/${s.id}`, "DELETE", {}); }}>删除档案</button></>}
        </div>{isAdmin && <div><h4>账户默认学生</h4>{s.accounts.map((a) => <button key={a.userId} className="auth-button" disabled={busy || a.isDefault} onClick={() => void mutate(`/api/v1/learning/students/${s.id}/default`, "PUT", { userId: a.userId })}>为 {accounts.find((u) => u.id === a.userId)?.displayName ?? a.userId} 设为默认</button>)}</div>}
      </article>)}
    </section>
    {grantStudent && <section className="auth-card"><h2>{grantStudent.name} · 学科有效期</h2><p>开始、结束日期均包含当天，以 UTC 日期判断。结束日期留空表示长期开放。</p><form className="auth-form" onSubmit={(e) => { e.preventDefault(); void mutate(`/api/v1/learning/students/${grantStudent.id}/subjects`, "PUT", { subjects: grants }).then((ok) => { if (ok) setGrantStudent(null); }); }}>
      {LEARNING_SUBJECTS.map((subject) => { const grant = grants.find((g) => g.subject === subject); return <fieldset key={subject}><legend><label><input type="checkbox" checked={!!grant} onChange={(e) => setGrants(e.target.checked ? [...grants, { subject, startDate: new Date().toISOString().slice(0, 10), endDate: null }] : grants.filter((g) => g.subject !== subject))} />{labels[subject]}</label></legend>{grant && <><label>开始日期<input type="date" required value={grant.startDate} onChange={(e) => setGrants(grants.map((g) => g.subject === subject ? { ...g, startDate: e.target.value } : g))} /></label><label>结束日期<input type="date" min={grant.startDate} value={grant.endDate ?? ""} onChange={(e) => setGrants(grants.map((g) => g.subject === subject ? { ...g, endDate: e.target.value || null } : g))} /></label></>}</fieldset>; })}
      <div className="auth-actions"><button className="auth-button auth-primary" disabled={busy}>保存有效期</button><button type="button" className="auth-button" onClick={() => setGrantStudent(null)}>取消</button></div>
    </form></section>}
  </>;
}
export function LearnersPage() { return <LearningShell title="学生档案"><LearnerWorkspace /></LearningShell>; }
