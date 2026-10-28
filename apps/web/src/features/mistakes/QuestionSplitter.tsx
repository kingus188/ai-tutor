"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { QuestionSplitBox, SplitQuestion, SplitQuestionsResponse } from "@ai-tutor/shared";
import { learningRequest } from "../learning/api";
import {
  MAX_QUESTIONS, MAX_REGIONS, assertPreviewBudget, calculateCropLayout,
  calculatePixelCrop, decodeCropSource, parseSplitQuestions, pngDataUrl,
  renderQuestionPng, validateQuestions,
  type CropSource, type ImageSize,
} from "./question-crops";
import "./question-split.css";

type SplitterProps = {
  images: string[];
  studentId: string;
  subject: string;
  disabled: boolean;
  onApply: (images: string[]) => void;
  onBusyChange: (busy: boolean) => void;
};
interface EditableQuestion extends SplitQuestion { id: number; selected: boolean; }
interface SourcePage { size: ImageSize | null; questions: EditableQuestion[]; error: string; }
interface Preview { key: string; url?: string; blob?: Blob; size?: ImageSize; error?: string; }
const BOX_FIELDS = ["x1", "y1", "x2", "y2"] as const;
const FIELD_LABELS = { x1: "左 x1", y1: "上 y1", x2: "右 x2", y2: "下 y2" };
const fullBox = (): QuestionSplitBox => ({ x1: 0, y1: 0, x2: 1000, y2: 1000 });
const failureMessage = (error: unknown) => error instanceof Error ? error.message : "处理失败，请重试。";
const cropKey = (question: EditableQuestion) => JSON.stringify(question.regions);

/** The parent remains responsible for upload/persistence; applying only returns local PNG data URLs. */
export function QuestionSplitter(props: SplitterProps) {
  // Reset before commit, not in a passive effect: an old student's results must never be actionable.
  const [scope, setScope] = useState(() => ({ images: [...props.images], studentId: props.studentId, subject: props.subject, version: 0 }));
  if (scope.studentId !== props.studentId || scope.subject !== props.subject
    || scope.images.length !== props.images.length || scope.images.some((image, index) => image !== props.images[index])) {
    setScope({ images: [...props.images], studentId: props.studentId, subject: props.subject, version: scope.version + 1 });
    return null;
  }
  return <SplitterSession key={scope.version} {...props} images={scope.images} />;
}

function SplitterSession({ images, studentId, subject, disabled, onApply, onBusyChange }: SplitterProps) {
  const [pages, setPages] = useState<SourcePage[]>(() => images.map(() => ({ size: null, questions: [], error: "" })));
  const [previews, setPreviews] = useState<Record<number, Preview>>({});
  const [recognizing, setRecognizing] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [progress, setProgress] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [seconds, setSeconds] = useState(0);
  const [previewRevision, setPreviewRevision] = useState(0);
  const operation = useRef<AbortController | null>(null);
  const previewOperation = useRef<AbortController | null>(null);
  const nextId = useRef(1);
  const alive = useRef(true);
  const callbacks = useRef({ onApply, onBusyChange });
  const reportedBusy = useRef(false);
  const previewPaused = useRef(false);
  const busy = recognizing || previewing || applying;
  const locked = disabled || busy;
  // The parent also reflects our busy state into disabled; preview work must not interrupt typing.
  const editLocked = recognizing || applying || (disabled && !previewing);

  useLayoutEffect(() => { callbacks.current = { onApply, onBusyChange }; }, [onApply, onBusyChange]);
  useLayoutEffect(() => {
    if (reportedBusy.current !== busy) {
      reportedBusy.current = busy;
      callbacks.current.onBusyChange(busy);
    }
  }, [busy]);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      operation.current?.abort();
      previewOperation.current?.abort();
      if (reportedBusy.current) { reportedBusy.current = false; callbacks.current.onBusyChange(false); }
    };
  }, []);
  useEffect(() => {
    if (!busy) return;
    const started = Date.now();
    setSeconds(0);
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);

  // Selection and label edits do not invalidate or decode the same source again.
  const geometry = JSON.stringify(pages.map(page => ({ size: page.size, questions: page.questions.map(question => ({ id: question.id, regions: question.regions })) })));
  const previewPages = useMemo(() => pages.map(page => ({ size: page.size, questions: page.questions })), [geometry]);
  useEffect(() => {
    setPreviewing(false);
    setPreviews({});
    if (recognizing || previewPaused.current || !previewPages.some(page => page.questions.length > 0)) return;
    const controller = new AbortController();
    previewOperation.current = controller;
    const urls: string[] = [];
    let totalBytes = 0;
    let totalPixels = 0;
    const current = () => alive.current && !controller.signal.aborted;
    const publish = (id: number, preview: Preview) => { if (current()) setPreviews(previous => ({ ...previous, [id]: preview })); };
    setPreviewing(true);
    setPreviews({});
    void (async () => {
      for (const [pageIndex, page] of previewPages.entries()) {
        if (!current()) return;
        const issues = validateQuestions(page.questions);
        let source: CropSource | undefined;
        try {
          for (const [questionIndex, question] of page.questions.entries()) {
            const issue = issues.find(item => item.questionIndex === questionIndex);
            const key = cropKey(question);
            if (issue) { publish(question.id, { key, error: issue.message }); continue; }
            try {
              const layout = calculateCropLayout(page.size!, question.regions);
              const pixels = layout.width * layout.height;
              assertPreviewBudget(totalBytes, totalPixels + pixels);
              source ??= await decodeCropSource(images[pageIndex], controller.signal);
              const output = await renderQuestionPng(source, question.regions, controller.signal);
              if (!current()) return;
              assertPreviewBudget(totalBytes + output.blob.size, totalPixels + pixels);
              totalBytes += output.blob.size;
              totalPixels += pixels;
              const url = URL.createObjectURL(output.blob);
              urls.push(url);
              publish(question.id, { key, url, ...output });
            } catch (failure) {
              if (!current()) return;
              publish(question.id, { key, error: failureMessage(failure) });
            }
          }
        } finally { source?.close(); }
      }
    })().catch(failure => { if (current()) setError(failureMessage(failure)); }).finally(() => {
      if (current()) { setPreviewing(false); previewOperation.current = null; }
    });
    return () => { controller.abort(); urls.forEach(url => URL.revokeObjectURL(url)); };
  }, [images, previewPages, previewRevision, recognizing]);

  function updatePage(index: number, update: (page: SourcePage) => SourcePage) {
    previewPaused.current = false;
    setPages(previous => previous.map((page, pageIndex) => pageIndex === index ? update(page) : page));
  }
  function updateQuestion(pageIndex: number, id: number, update: (question: EditableQuestion) => EditableQuestion) {
    updatePage(pageIndex, page => ({ ...page, questions: page.questions.map(question => question.id === id ? update(question) : question) }));
    setNotice("");
  }
  function isCurrent(controller: AbortController) { return alive.current && operation.current === controller && !controller.signal.aborted; }
  function cancel() {
    previewPaused.current = true;
    operation.current?.abort(); operation.current = null;
    previewOperation.current?.abort(); previewOperation.current = null;
    setRecognizing(false); setApplying(false); setPreviewing(false);
    setProgress(""); setNotice("已取消当前操作，未应用任何新裁图。可重试或手动调整。");
  }

  async function recognize(indices: number[]) {
    if (locked || operation.current || !studentId || !subject || !indices.length) return;
    const controller = new AbortController();
    operation.current = controller;
    setRecognizing(true); setError(""); setNotice("");
    setPages(previous => previous.map((page, index) => indices.includes(index) ? { ...page, questions: [], error: "" } : page));
    try {
      for (const [position, index] of indices.entries()) {
        if (!isCurrent(controller)) return;
        setProgress(`正在识别第 ${index + 1} 张原图（本次 ${position + 1}/${indices.length}）`);
        try {
          const source = await decodeCropSource(images[index], controller.signal);
          const size = { width: source.width, height: source.height };
          source.close();
          if (!isCurrent(controller)) return;
          updatePage(index, page => ({ ...page, size }));
          const response = await learningRequest<SplitQuestionsResponse>("/api/v1/mistakes/split", {
            method: "POST", body: JSON.stringify({ studentId, subject, image: images[index] }), signal: controller.signal,
          });
          if (!isCurrent(controller)) return;
          const questions = parseSplitQuestions(response).map(question => ({ ...question, id: nextId.current++, selected: true }));
          updatePage(index, page => ({ ...page, questions, error: "" }));
        } catch (failure) {
          if (!isCurrent(controller)) return;
          updatePage(index, page => ({ ...page, error: failureMessage(failure) }));
        }
      }
    } finally {
      if (isCurrent(controller)) { operation.current = null; setRecognizing(false); setProgress(""); }
    }
  }

  async function addQuestion(index: number) {
    if (locked || operation.current || pages[index].questions.length >= MAX_QUESTIONS) return;
    const append = (size: ImageSize) => {
      const id = nextId.current++;
      updatePage(index, page => ({ ...page, size, error: "", questions: [...page.questions, { id, label: `手动题 ${page.questions.length + 1}`, selected: true, regions: [fullBox()] }] }));
    };
    setError(""); setNotice("新题默认覆盖整张图，请按原图调整区域，避免与其他题重叠。");
    if (pages[index].size) { append(pages[index].size); return; }
    const controller = new AbortController();
    operation.current = controller; setRecognizing(true); setProgress(`正在打开第 ${index + 1} 张原图`);
    try {
      const source = await decodeCropSource(images[index], controller.signal);
      const size = { width: source.width, height: source.height }; source.close();
      if (isCurrent(controller)) append(size);
    } catch (failure) {
      if (isCurrent(controller)) updatePage(index, page => ({ ...page, error: failureMessage(failure) }));
    } finally {
      if (isCurrent(controller)) { operation.current = null; setRecognizing(false); setProgress(""); }
    }
  }

  const issues = pages.map(page => validateQuestions(page.questions));
  const selectedQuestions = pages.flatMap(page => page.questions.filter(question => question.selected));
  const selectedReady = selectedQuestions.length > 0 && selectedQuestions.every(question => {
    const preview = previews[question.id];
    return preview?.key === cropKey(question) && !!preview.blob && !preview.error;
  });
  const canApply = !locked && selectedReady && issues.every(items => items.length === 0)
    && pages.every(page => !!page.size && !page.error);

  async function applySelected() {
    if (!canApply || operation.current) return;
    const controller = new AbortController();
    operation.current = controller; setApplying(true); setError(""); setNotice("");
    try {
      const results: string[] = [];
      for (const question of selectedQuestions) {
        const blob = previews[question.id]?.blob;
        if (!blob) throw new Error("裁图尚未就绪，请重新生成后再确认。");
        results.push(await pngDataUrl(blob, controller.signal));
      }
      if (isCurrent(controller)) callbacks.current.onApply(results);
    } catch (failure) { if (isCurrent(controller)) setError(failureMessage(failure)); }
    finally { if (isCurrent(controller)) { operation.current = null; setApplying(false); } }
  }

  return <section className="question-splitter auth-form" aria-label="分题与裁图">
    <div className="question-split-heading"><h3>先分题，再保留错题</h3><span className="auth-badge">原图像素裁剪 · 不改写题目</span></div>
    <p className="auth-hint">AI 只识别题目区域。请核对原图与真实裁图，勾选需保留的错题。同题的图形与文字可分成多个区域，按区域顺序原分辨率垂直拼接。</p>
    <div className="auth-actions">
      <button type="button" className="auth-button" disabled={locked || !images.length || !studentId || !subject} onClick={() => void recognize(images.map((_, index) => index))}>{pages.some(page => page.questions.length) ? "重新识别全部图片" : "识别并分题"}</button>
      {busy && <button type="button" className="auth-button" onClick={cancel}>取消当前操作</button>}
      {!busy && pages.some(page => page.questions.length) && <button type="button" className="auth-button" disabled={disabled} onClick={() => { previewPaused.current = false; setError(""); setPreviewRevision(value => value + 1); }}>重新生成裁图</button>}
    </div>
    {!images.length && <p className="auth-hint">请先选择错题图片。</p>}
    {images.length > 0 && (!studentId || !subject) && <p className="auth-hint">请先选择学生与科目，或使用手动补题。</p>}
    <div className="question-split-status" role="status" aria-live="polite" aria-atomic="true">{busy ? `${recognizing ? progress || "正在识别" : applying ? "正在准备选中裁图" : "正在生成真实 PNG 裁图"} · 已用时 ${seconds} 秒，可随时取消。` : notice}</div>
    {error && <p className="auth-feedback auth-error" role="alert">{error}</p>}
    {pages.map((page, pageIndex) => <section className="question-split-source" key={pageIndex} aria-label={`原图 ${pageIndex + 1} 的分题结果`}>
      <div className="question-split-heading"><h4>原图 {pageIndex + 1}{page.size && <small> · {page.size.width} × {page.size.height} 像素</small>}</h4><span className="auth-hint">{page.questions.length}/{MAX_QUESTIONS} 题</span></div>
      {page.error && <p className="auth-feedback auth-error" role="alert">{page.error} 可重试识别或手动补题。</p>}
      <div className="auth-actions">
        <button type="button" className="auth-button" disabled={locked || !studentId || !subject} onClick={() => void recognize([pageIndex])}>{page.error ? "重试此图识别" : "识别此图"}</button>
        <button type="button" className="auth-button" disabled={locked || page.questions.length >= MAX_QUESTIONS} onClick={() => void addQuestion(pageIndex)}>手动补题</button>
      </div>
      {page.size && <figure className="question-split-original">
        <div className="question-split-image-stage">
          <img src={images[pageIndex]} width={page.size.width} height={page.size.height} alt={`原图 ${pageIndex + 1}，标框编号与下方题目、区域对应`} />
          {page.questions.flatMap((question, questionIndex) => question.regions.map((box, regionIndex) => {
            try { calculatePixelCrop(page.size!, box); } catch { return null; }
            return <span key={`${question.id}-${regionIndex}`} className={`question-split-box${question.selected ? "" : " question-split-box-muted"}`} aria-hidden="true" style={{ left: `${box.x1 / 10}%`, top: `${box.y1 / 10}%`, width: `${(box.x2 - box.x1) / 10}%`, height: `${(box.y2 - box.y1) / 10}%` }}><b>{questionIndex + 1}.{regionIndex + 1}</b></span>;
          }))}
        </div>
        <figcaption className="auth-hint">框号为「题号.区域号」。坐标基于整张原图，0 是左/上，1000 是右/下。</figcaption>
      </figure>}
      {!page.questions.length && <p className="auth-hint">尚无分题结果。可识别此图，或手动补题后输入区域坐标。</p>}
      <div className="question-split-questions">{page.questions.map((question, questionIndex) => {
        const candidate = previews[question.id];
        const preview = candidate?.key === cropKey(question) ? candidate : undefined;
        const questionIssues = issues[pageIndex].filter(issue => issue.questionIndex === questionIndex);
        return <article className="question-split-question" key={question.id} aria-label={`原图 ${pageIndex + 1} 第 ${questionIndex + 1} 题`}>
          <div className="question-split-heading">
            <label className="question-split-check"><input type="checkbox" checked={question.selected} disabled={editLocked} onChange={event => updateQuestion(pageIndex, question.id, current => ({ ...current, selected: event.target.checked }))} />保留第 {questionIndex + 1} 题：{question.label || "未命名"}</label>
            <button type="button" className="auth-button auth-danger" disabled={editLocked} aria-label={`删除原图 ${pageIndex + 1} 第 ${questionIndex + 1} 题`} onClick={() => updatePage(pageIndex, current => ({ ...current, questions: current.questions.filter(item => item.id !== question.id) }))}>删除误识别题</button>
          </div>
          <label>题目标号<input value={question.label} maxLength={200} disabled={editLocked} onChange={event => updateQuestion(pageIndex, question.id, current => ({ ...current, label: event.target.value }))} /></label>
          <div className="question-split-crop">
            {preview?.url && preview.size && <><a href={preview.url} target="_blank" rel="noreferrer" aria-label={`查看第 ${questionIndex + 1} 题完整分辨率裁图`}><img src={preview.url} width={preview.size.width} height={preview.size.height} alt={`第 ${questionIndex + 1} 题真实裁图：${question.label}`} loading="lazy" /></a><p className="auth-hint">{preview.size.width} × {preview.size.height} 像素 · {((preview.blob?.size ?? 0) / 1024).toFixed(0)} KB · PNG</p></>}
            {!preview?.url && !preview?.error && <p className="auth-hint">{busy ? "正在准备真实裁图…" : "裁图未就绪，请点击「重新生成裁图」。"}</p>}
            {preview?.error && <p className="auth-feedback auth-error" role="alert">{preview.error}</p>}
          </div>
          {questionIssues.length > 0 && <p className="question-split-validation" role="alert">{[...new Set(questionIssues.map(issue => issue.message))].join(" ")}</p>}
          <fieldset className="question-split-regions" disabled={editLocked}>
            <legend>调整裁剪区域（0 至 1000 的整数，按下列顺序拼接）</legend>
            {question.regions.map((box, regionIndex) => <div className="question-split-region" key={regionIndex}>
              <strong>区域 {questionIndex + 1}.{regionIndex + 1}</strong>
              <div className="question-split-coordinates">{BOX_FIELDS.map(field => <label key={field}>{FIELD_LABELS[field]}<input type="number" inputMode="numeric" min={0} max={1000} step={1} value={Number.isNaN(box[field]) ? "" : box[field]} aria-label={`原图 ${pageIndex + 1} 第 ${questionIndex + 1} 题区域 ${regionIndex + 1} ${FIELD_LABELS[field]}`} aria-invalid={questionIssues.some(issue => issue.regionIndex === regionIndex)} onChange={event => updateQuestion(pageIndex, question.id, current => ({ ...current, regions: current.regions.map((region, index) => index === regionIndex ? { ...region, [field]: event.target.value === "" ? Number.NaN : Number(event.target.value) } : region) }))} /></label>)}</div>
              <div className="auth-actions">
                <button type="button" className="auth-button" disabled={regionIndex === 0} onClick={() => updateQuestion(pageIndex, question.id, current => ({ ...current, regions: current.regions.map((region, index) => index === regionIndex - 1 ? current.regions[regionIndex] : index === regionIndex ? current.regions[regionIndex - 1] : region) }))}>区域上移</button>
                <button type="button" className="auth-button auth-danger" onClick={() => updateQuestion(pageIndex, question.id, current => ({ ...current, regions: current.regions.filter((_, index) => index !== regionIndex) }))}>删除此区域</button>
              </div>
            </div>)}
            <button type="button" className="auth-button" disabled={question.regions.length >= MAX_REGIONS} onClick={() => updateQuestion(pageIndex, question.id, current => ({ ...current, regions: [...current.regions, fullBox()] }))}>增加区域（{question.regions.length}/{MAX_REGIONS}）</button>
          </fieldset>
          <div className="auth-actions"><button type="button" className="auth-button" disabled={locked || !preview?.url || !!questionIssues.length} onClick={() => {
            if (!preview?.url) return;
            const link = document.createElement("a"); link.href = preview.url; link.download = `question-${pageIndex + 1}-${questionIndex + 1}.png`;
            document.body.append(link); link.click(); link.remove();
          }}>下载此题 PNG</button></div>
        </article>;
      })}</div>
    </section>)}
    {pages.some(page => page.questions.length > 0) && <div className="question-split-confirm">
      <p className="auth-hint">已选 {selectedQuestions.length} 题。确认只替换待上传图片，不会保存到服务器；仍需在上传区提交。非法或重叠区域必须先修正，未选中任何题目时不可确认。</p>
      <button type="button" className="auth-button auth-primary" disabled={!canApply} onClick={() => void applySelected()}>确认应用选中裁图（{selectedQuestions.length} 张）</button>
    </div>}
  </section>;
}
