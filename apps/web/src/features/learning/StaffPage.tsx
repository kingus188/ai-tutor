"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { LEARNING_SUBJECTS, type AuthUserPage, type LearningOverview, type LearningStaff, type LearningSubject } from "@ai-tutor/shared";
import { Feedback } from "../auth/AuthShell";
import { LearningShell } from "./LearningShell";
import { learningRequest } from "./api";

const labels: Record<LearningSubject, string> = { chinese: "语文", math: "数学", english: "英语", physics: "物理", chemistry: "化学", biology: "生物", history: "历史", geography: "地理", politics: "政治" };
function StaffWorkspace() {
  const [overview, setOverview] = useState<LearningOverview | null>(null); const [staff, setStaff] = useState<LearningStaff[]>([]); const [users, setUsers] = useState<AuthUserPage["items"]>([]);
  const [error, setError] = useState(""); const [notice, setNotice] = useState(""); const [busy, setBusy] = useState(false); const [editing, setEditing] = useState<string | null>(null);
  const [userId, setUserId] = useState(""); const [kind, setKind] = useState<LearningStaff["kind"]>("teacher"); const [subjects, setSubjects] = useState<LearningSubject[]>([]); const [studentIds, setStudentIds] = useState<string[]>([]); const [query, setQuery] = useState("");
  const load = useCallback(async () => {
    const result = await learningRequest<LearningOverview>("/api/v1/learning/me"); setOverview(result);
    if (!result.user.roles.some((r) => r.name === "administrator")) return;
    const memberships = await learningRequest<LearningStaff[]>("/api/v1/learning/staff"); setStaff(memberships);
    const allUsers: AuthUserPage["items"] = [];
    for (let page = 1; ; page++) { const batch = await learningRequest<AuthUserPage>(`/api/v1/admin/users?page=${page}&pageSize=100`); allUsers.push(...batch.items); if (page * batch.pageSize >= batch.total) break; }
    setUsers(allUsers);
  }, []);
  useEffect(() => { void load().catch((e: Error) => setError(e.message)); }, [load]);
  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      await learningRequest(`/api/v1/learning/staff${editing ? `/${editing}` : ""}`, { method: editing ? "PATCH" : "POST", body: JSON.stringify(editing ? { subjects, studentIds } : { userId, kind, subjects, studentIds }) });
      await load(); setEditing(null); setUserId(""); setSubjects([]); setStudentIds([]); setNotice("教职身份与分配已保存");
    } catch (e) { setError(e instanceof Error ? e.message : "保存失败"); } finally { setBusy(false); }
  }
  async function remove(member: LearningStaff) {
    if (!window.confirm("移除此教职身份及其全部学生分配？登录账户不会删除。")) return;
    setBusy(true); setError(""); setNotice("");
    try { await learningRequest(`/api/v1/learning/staff/${member.userId}`, { method: "DELETE", body: "{}" }); await load(); if (editing === member.userId) { setEditing(null); setUserId(""); setSubjects([]); setStudentIds([]); } setNotice("已移除教职身份"); }
    catch (e) { setError(e instanceof Error ? e.message : "移除失败"); } finally { setBusy(false); }
  }
  const isAdmin = overview?.user.roles.some((r) => r.name === "administrator");
  return <><Feedback error={error} notice={notice} />{!overview && !error && <p role="status">正在读取教职身份…</p>}{error && <button className="auth-button" onClick={() => void load().catch((e: Error) => setError(e.message))}>重新加载</button>}
    {overview && !isAdmin && <section className="auth-card"><h2>我的教职身份</h2>{overview.staff ? <><p>{overview.staff.kind === "teacher" ? "教师" : "助教"} · {overview.staff.subjects.map((s) => labels[s]).join("、")}</p><h3>分配的学生</h3><ul>{overview.students.filter((s) => overview.staff!.studentIds.includes(s.id)).map((s) => <li key={s.id}>{s.name} · {s.grade}</li>)}</ul><p>需要调整学科或学生分配时，请联系管理员。</p></> : <p>当前账户没有教职身份。教师、助教身份须由管理员分配；账户角色本身不会授予教学权限。</p>}</section>}
    {overview && isAdmin && <><section className="auth-card"><h2>{editing ? "调整教职分配" : "添加教职身份"}</h2><p>同一个账户只能拥有教师或助教之一。变更身份前，须先移除原身份。学科授权与学生分配分别生效。</p>
      <form className="auth-form" onSubmit={(e) => void save(e)}><label>登录账户<select required value={userId} disabled={!!editing} onChange={(e) => setUserId(e.target.value)}><option value="">选择账户</option>{users.filter((u) => u.id === editing || !staff.some((s) => s.userId === u.id)).map((u) => <option key={u.id} value={u.id}>{u.displayName} · {u.username}</option>)}</select></label>
        <label>教职身份<select value={kind} disabled={!!editing} onChange={(e) => setKind(e.target.value as LearningStaff["kind"])}><option value="teacher">教师</option><option value="assistant">助教</option></select></label>
        <fieldset><legend>授权学科（至少一个）</legend>{LEARNING_SUBJECTS.map((subject) => <label key={subject}><input type="checkbox" checked={subjects.includes(subject)} onChange={(e) => setSubjects(e.target.checked ? [...subjects, subject] : subjects.filter((s) => s !== subject))} />{labels[subject]}</label>)}</fieldset>
        <fieldset><legend>分配学生</legend>{overview.students.map((student) => <label key={student.id}><input type="checkbox" checked={studentIds.includes(student.id)} onChange={(e) => setStudentIds(e.target.checked ? [...studentIds, student.id] : studentIds.filter((s) => s !== student.id))} />{student.name} · {student.grade}</label>)}{overview.students.length === 0 && <p>先创建学生档案，再进行分配。</p>}</fieldset>
        <div className="auth-actions"><button className="auth-button auth-primary" disabled={busy || !userId || subjects.length === 0}>{busy ? "保存中…" : "保存教职分配"}</button>{editing && <button type="button" className="auth-button" onClick={() => { setEditing(null); setUserId(""); setSubjects([]); setStudentIds([]); }}>取消编辑</button>}</div>
      </form></section>
      <section className="auth-card"><h2>教师与助教</h2><label>查找姓名或账户<input value={query} onChange={(e) => setQuery(e.target.value)} /></label>{staff.length === 0 && <p>还没有教职身份。请从上方选择一个已有账户。</p>}
        {staff.filter((s) => { const user = users.find((u) => u.id === s.userId); return `${user?.displayName ?? ""} ${user?.username ?? ""} ${s.userId}`.includes(query); }).map((s) => <article key={s.userId} className="auth-card"><h3>{users.find((u) => u.id === s.userId)?.displayName ?? s.userId} · {s.kind === "teacher" ? "教师" : "助教"}</h3><p>授权学科：{s.subjects.map((subject) => labels[subject]).join("、")}</p><p>分配学生（{s.studentIds.length}）：{s.studentIds.map((id) => overview.students.find((student) => student.id === id)?.name ?? id).join("、") || "暂无"}</p><div className="auth-actions"><button className="auth-button" onClick={() => { setEditing(s.userId); setUserId(s.userId); setKind(s.kind); setSubjects(s.subjects); setStudentIds(s.studentIds); }}>管理学科与学生</button><button className="auth-button" disabled={busy} onClick={() => void remove(s)}>移除教职身份</button></div></article>)}
      </section></>}
  </>;
}
export function StaffPage() { return <LearningShell title="教职管理"><StaffWorkspace /></LearningShell>; }
