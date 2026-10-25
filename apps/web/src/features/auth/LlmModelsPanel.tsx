"use client";

import { useEffect, useState } from "react";
import type { LlmModelsView, LlmModelTestResult, SaveLlmModelSettings } from "@ai-tutor/shared";
import { AuthApiError, errorText, request } from "./api";
import { formatDate } from "./AuthShell";

function seconds(ms: number | null): string {
  return ms === null ? "—" : ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`;
}

function sameSettings(a: SaveLlmModelSettings, b: SaveLlmModelSettings): boolean {
  return a.fallbackAfterSeconds === b.fallbackAfterSeconds && a.order.join() === b.order.join() && [...a.disabled].sort().join() === [...b.disabled].sort().join();
}

// 管理后台的「模型配置」：调整启用、优先级和首字超时，保存后立即生效。
// 模型地址、模型名和 API Key 来自服务器环境变量，这里不能修改，也看不到 Key。
export function LlmModelsPanel({ onAuthFailure }: { onAuthFailure: (status: 401 | 403) => void }) {
  const [view, setView] = useState<LlmModelsView | null>(null);
  const [draft, setDraft] = useState<SaveLlmModelSettings | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, LlmModelTestResult>>({});
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);

  function fail(failure: unknown) {
    setError(errorText(failure));
    if (failure instanceof AuthApiError && (failure.status === 401 || failure.status === 403)) onAuthFailure(failure.status);
  }

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError("");
    request<LlmModelsView>("/admin/llm/models", "GET", undefined, controller.signal)
      .then((result) => { if (controller.signal.aborted) return; setView(result); setDraft({ order: result.settings.order, disabled: result.settings.disabled, fallbackAfterSeconds: result.settings.fallbackAfterSeconds }); })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        setError(errorText(failure));
        if (failure instanceof AuthApiError && (failure.status === 401 || failure.status === 403)) onAuthFailure(failure.status);
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [revision, onAuthFailure]);

  if (loading && !view) return <section className="auth-card"><p role="status">正在加载模型配置…</p></section>;
  if (!view || !draft) return <section className="auth-card">{error ? <><p className="auth-feedback auth-error" role="alert">{error}</p><button className="auth-button" onClick={() => setRevision((value) => value + 1)}>重新加载</button></> : null}</section>;

  const profiles = new Map(view.profiles.map((profile) => [profile.id, profile]));
  const enabled = draft.order.filter((id) => !draft.disabled.includes(id));
  const dirty = !sameSettings(draft, view.settings);
  const validWait = Number.isInteger(draft.fallbackAfterSeconds) && draft.fallbackAfterSeconds >= 0 && draft.fallbackAfterSeconds <= view.maxFallbackAfterSeconds;

  function move(id: string, offset: -1 | 1) {
    setDraft((current) => {
      if (!current) return current;
      const order = [...current.order];
      const index = order.indexOf(id), target = index + offset;
      if (target < 0 || target >= order.length) return current;
      [order[index], order[target]] = [order[target]!, order[index]!];
      return { ...current, order };
    });
    setNotice("");
  }

  function toggle(id: string) {
    setDraft((current) => current && { ...current, disabled: current.disabled.includes(id) ? current.disabled.filter((value) => value !== id) : [...current.disabled, id] });
    setNotice("");
  }

  async function save() {
    if (!draft) return;
    setSaving(true); setError(""); setNotice("");
    try {
      const result = await request<LlmModelsView>("/admin/llm/models/settings", "PUT", draft);
      setView(result);
      setDraft({ order: result.settings.order, disabled: result.settings.disabled, fallbackAfterSeconds: result.settings.fallbackAfterSeconds });
      setNotice("已保存，新的请求立即按此设置选择模型。");
    } catch (failure) { fail(failure); } finally { setSaving(false); }
  }

  async function test(id: string) {
    setTesting(id); setError("");
    try {
      const result = await request<LlmModelTestResult>(`/admin/llm/models/${encodeURIComponent(id)}/test`, "POST", {});
      setTests((current) => ({ ...current, [id]: result }));
      // 测试占用了额度，刷新今日用量；未保存的调整保留在草稿里
      const latest = await request<LlmModelsView>("/admin/llm/models");
      setView(latest);
    } catch (failure) { fail(failure); } finally { setTesting(null); }
  }

  return <section className="auth-card">
    <div className="auth-card-heading"><h2>模型配置</h2><div className="auth-actions">
      <button className="auth-button" disabled={saving || !dirty} onClick={() => { setDraft({ order: view.settings.order, disabled: view.settings.disabled, fallbackAfterSeconds: view.settings.fallbackAfterSeconds }); setNotice(""); }}>还原</button>
      <button className="auth-button auth-primary" disabled={saving || !dirty || !validWait || enabled.length === 0} onClick={() => void save()}>{saving ? "正在保存…" : "保存"}</button>
    </div></div>
    <p className="auth-hint">排在最前面的已启用模型是默认模型；它在出第一个字之前失败或超时，会依次换下一个已启用的模型。已经开始输出后不会再切换。模型地址、模型名和 API Key 在服务器环境变量中配置，修改后需要重建容器。</p>
    {error && <p className="auth-feedback auth-error" role="alert">{error}</p>}
    {notice && <p className="auth-feedback auth-success" role="status">{notice}</p>}

    <ol className="llm-models">{draft.order.map((id, index) => {
      const profile = profiles.get(id);
      if (!profile) return null;
      const on = !draft.disabled.includes(id);
      const rank = enabled.indexOf(id);
      const result = tests[id];
      return <li className={`llm-model${on ? "" : " llm-model-off"}`} key={id}>
        <div className="llm-model-main">
          <div><strong>{profile.label}</strong> <span className="auth-badge">{on ? rank === 0 ? "默认" : `备用 ${rank}` : "已停用"}</span>
            <span className="auth-hint auth-block">{profile.id} · {profile.model}</span>
            <span className="auth-hint auth-block">{profile.baseURL} · Key 来自 {profile.apiKeyEnv}</span>
            <span className="auth-hint auth-block">今日调用 {profile.usedToday}{profile.dailyCalls !== null ? ` / 上限 ${profile.dailyCalls}` : "（未设单独上限）"}</span>
          </div>
          <div className="auth-row-actions">
            <button disabled={saving || index === 0} aria-label={`上移 ${profile.label}`} onClick={() => move(id, -1)}>上移</button>
            <button disabled={saving || index === draft.order.length - 1} aria-label={`下移 ${profile.label}`} onClick={() => move(id, 1)}>下移</button>
            <button disabled={saving || (on && enabled.length === 1)} title={on && enabled.length === 1 ? "至少要启用一个模型" : undefined} onClick={() => toggle(id)}>{on ? "停用" : "启用"}</button>
            <button disabled={testing !== null} onClick={() => void test(id)}>{testing === id ? "测试中…" : "测试"}</button>
          </div>
        </div>
        {result && <p className={`auth-feedback ${result.ok ? "auth-success" : "auth-error"}`} role="status">{result.ok ? `可用：首字 ${seconds(result.firstOutputMs)}，总耗时 ${seconds(result.durationMs)}，回答“${result.reply}”` : `不可用（${result.error}），耗时 ${seconds(result.durationMs)}`}</p>}
      </li>;
    })}</ol>
    <p className="auth-hint">“测试”只调用这一个模型并发送一句简单问题，会占用每日额度，并在运行数据中记为“后台测试”。</p>

    <form className="auth-form llm-wait" onSubmit={(event) => { event.preventDefault(); if (dirty && validWait) void save(); }}>
      <label>流式对话等待首字的秒数，超过就切换下一个模型
        <input type="number" min={0} max={view.maxFallbackAfterSeconds} step={1} value={draft.fallbackAfterSeconds} disabled={saving} onChange={(event) => { setDraft({ ...draft, fallbackAfterSeconds: Number(event.target.value) }); setNotice(""); }} aria-describedby="llm-wait-hint" />
      </label>
      <p id="llm-wait-hint" className="auth-hint">0 表示只在出错时切换。范围 0–{view.maxFallbackAfterSeconds} 秒；思考过程也算首字。识题、解题和错题分析不按时间切换，只在出错时切换。最后一个可用模型不会因超时被放弃。</p>
    </form>

    <h3 className="llm-section-title">修改记录</h3>
    {view.settings.updatedAt && <p className="auth-hint">最近一次由 {view.settings.updatedBy} 于 {formatDate(view.settings.updatedAt)} 修改。</p>}
    {view.audit.length === 0 ? <p className="auth-empty">还没有修改记录，当前为默认设置。</p> : <div className="auth-table-wrap"><table className="auth-table"><caption className="auth-sr-only">模型配置修改记录</caption><thead><tr><th scope="col">时间</th><th scope="col">管理员</th><th scope="col">优先级（启用的）</th><th scope="col">等待首字</th></tr></thead><tbody>{view.audit.map((entry, index) => <tr key={`${entry.at}-${index}`}>
      <td>{formatDate(entry.at)}</td><td>{entry.actor}</td>
      <td>{entry.after.order.filter((id) => !entry.after.disabled.includes(id)).join(" → ")}{entry.after.disabled.length > 0 && <span className="auth-hint auth-block">停用：{entry.after.disabled.join("、")}</span>}</td>
      <td>{entry.after.fallbackAfterSeconds} 秒</td>
    </tr>)}</tbody></table></div>}
  </section>;
}
