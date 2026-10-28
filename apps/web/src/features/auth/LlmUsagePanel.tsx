"use client";

import { useEffect, useState } from "react";
import type { LlmCall, LlmUsageStats } from "@ai-tutor/shared";
import { AuthApiError, errorText, request } from "./api";

const ranges = [{ hours: 24, label: "24 小时" }, { hours: 168, label: "7 天" }, { hours: 720, label: "30 天" }];
const operations: Record<string, string> = { chat: "对话", recognize: "识题", solve: "解题", "mistake-analysis": "错题分析", "mistake-split": "分题识别", "admin-test": "后台测试", unknown: "其他" };
const statuses: Record<LlmCall["status"], string> = { ok: "成功", error: "失败", cancelled: "已取消" };

function duration(ms: number | null): string {
  if (ms === null) return "—";
  return ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`;
}

function tokens(value: number | null): string {
  return value === null ? "—" : value.toLocaleString("zh-CN");
}

// 管理后台的「运行数据」：只读，数据来自后端的调用记录，不含题目、图片和回答
export function LlmUsagePanel({ onAuthFailure }: { onAuthFailure: (status: 401 | 403) => void }) {
  const [hours, setHours] = useState(24);
  const [stats, setStats] = useState<LlmUsageStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError("");
    request<LlmUsageStats>(`/admin/llm/usage?hours=${hours}`, "GET", undefined, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setStats(result); })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        setError(errorText(failure));
        if (failure instanceof AuthApiError && (failure.status === 401 || failure.status === 403)) onAuthFailure(failure.status);
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [hours, revision, onAuthFailure]);

  const quotaShare = stats && stats.quota.limit > 0 ? Math.min(100, Math.round((stats.quota.used / stats.quota.limit) * 100)) : 0;

  return <section className="auth-card">
    <div className="auth-card-heading"><h2>模型运行数据</h2><div className="auth-actions">
      <div className="auth-tabs" aria-label="统计时间范围">{ranges.map((range) => <button key={range.hours} aria-pressed={hours === range.hours} disabled={loading} onClick={() => setHours(range.hours)}>{range.label}</button>)}</div>
      <button className="auth-button" disabled={loading} onClick={() => setRevision((value) => value + 1)}>刷新</button>
    </div></div>
    <p className="auth-hint">只记录调用时间、用途、模型、耗时、token 数和错误类型，不保存题目、图片和回答；记录保留 {stats?.retentionDays ?? 30} 天。耗时只统计成功的调用，表中为中位数和最慢 10% 的起点。</p>
    {error && <p className="auth-feedback auth-error" role="alert">{error}</p>}
    {loading && !stats ? <p role="status">正在加载运行数据…</p> : stats && <>
      <dl className="auth-ledger llm-quota">
        <div><dt>今日额度</dt><dd>{stats.quota.used.toLocaleString("zh-CN")} / {stats.quota.limit.toLocaleString("zh-CN")} 次<span className="auth-hint auth-block">已用 {quotaShare}%，按 UTC 日期 {stats.quota.day} 计算，北京时间 08:00 重置</span></dd></div>
        <div><dt>范围内调用</dt><dd>{stats.models.reduce((total, model) => total + model.calls, 0).toLocaleString("zh-CN")} 次</dd></div>
      </dl>

      <h3 className="llm-section-title">按模型</h3>
      {stats.models.length === 0 ? <p className="auth-empty">这段时间没有模型调用。</p> : <div className="auth-table-wrap"><table className="auth-table"><caption className="auth-sr-only">各模型的调用次数、耗时和 token 用量</caption><thead><tr><th scope="col">模型</th><th scope="col">调用</th><th scope="col">失败 / 取消</th><th scope="col">兜底</th><th scope="col">首字耗时</th><th scope="col">总耗时</th><th scope="col">输入 / 输出 token</th></tr></thead><tbody>{stats.models.map((model) => <tr key={model.modelId}>
        <th scope="row"><strong>{model.modelId}</strong><span className="auth-hint auth-block">{model.model}</span></th>
        <td>{model.calls}<span className="auth-hint auth-block">成功 {model.ok}</span></td>
        <td>{model.errors > 0 ? <span className="auth-badge auth-badge-warning">{model.errors}</span> : 0} / {model.cancelled}</td>
        <td>{model.fallbacks}</td>
        <td>{duration(model.firstOutputP50Ms)}<span className="auth-hint auth-block">慢 10%：{duration(model.firstOutputP90Ms)}</span></td>
        <td>{duration(model.durationP50Ms)}<span className="auth-hint auth-block">慢 10%：{duration(model.durationP90Ms)}</span></td>
        <td>{tokens(model.inputTokens)} / {tokens(model.outputTokens)}</td>
      </tr>)}</tbody></table></div>}

      {stats.operations.length > 0 && <><h3 className="llm-section-title">按用途</h3><div className="auth-badges">{stats.operations.map((operation) => <span className={`auth-badge${operation.errors > 0 ? " auth-badge-warning" : ""}`} key={operation.operation}>{operations[operation.operation] ?? operation.operation}：{operation.calls} 次{operation.errors > 0 ? `，失败 ${operation.errors}` : ""}</span>)}</div></>}

      <h3 className="llm-section-title">最近调用</h3>
      {stats.recent.length === 0 ? <p className="auth-empty">还没有调用记录。</p> : <div className="auth-table-wrap"><table className="auth-table"><caption className="auth-sr-only">最近 {stats.recent.length} 次模型调用</caption><thead><tr><th scope="col">时间</th><th scope="col">用途</th><th scope="col">模型</th><th scope="col">结果</th><th scope="col">首字</th><th scope="col">总耗时</th><th scope="col">token</th></tr></thead><tbody>{stats.recent.map((call, index) => <tr key={`${call.at}-${index}`}>
        <td>{new Date(call.at).toLocaleString("zh-CN")}</td>
        <td>{operations[call.operation] ?? call.operation}</td>
        <td>{call.modelId}{call.attempt > 1 && <span className="auth-hint auth-block">第 {call.attempt} 个尝试</span>}</td>
        <td><span className={`auth-badge${call.status === "error" ? " auth-badge-warning" : ""}`}>{statuses[call.status]}</span>{call.error && call.status === "error" && <span className="auth-hint auth-block">{call.error}</span>}</td>
        <td>{duration(call.firstOutputMs)}</td>
        <td>{duration(call.durationMs)}</td>
        <td>{tokens(call.inputTokens)} / {tokens(call.outputTokens)}</td>
      </tr>)}</tbody></table></div>}
    </>}
  </section>;
}
