"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { LearningUpload, UploadClassification } from "@ai-tutor/shared";
import { LearningShell } from "./LearningShell";
import { learningRequest } from "./api";
import { Feedback } from "../auth/AuthShell";

type Student = { id: string; name: string; subjects: string[] };
const subjectLabels: Record<string,string> = {chinese:"语文",math:"数学",english:"英语",physics:"物理",chemistry:"化学",biology:"生物",history:"历史",geography:"地理",politics:"政治"};
const statusLabels: Record<LearningUpload["status"],string> = {staged:"待分类",processing:"待处理",review:"待审核",completed:"已完成",returned:"已退回"};

export function UploadsPage() {
  return <LearningShell title="学习图片"><UploadsContent /></LearningShell>;
}

function UploadsContent() {
  const [students,setStudents] = useState<Student[]>([]);
  const [studentId,setStudentId] = useState("");
  const [subject,setSubject] = useState("");
  const [classification,setClassification] = useState<UploadClassification>("mistake");
  const [uploads,setUploads] = useState<LearningUpload[]>([]);
  const [files,setFiles] = useState<File[]>([]);
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const [busy,setBusy] = useState(false);
  const [loading,setLoading] = useState(true);
  const student = students.find((item) => item.id === studentId);
  useEffect(() => {
    const controller = new AbortController();
    learningRequest<Student[]>("/api/v1/learning/students",{signal:controller.signal}).then((items) => {setStudents(items);setStudentId(items[0]?.id ?? "");setSubject(items[0]?.subjects[0] ?? "");}).catch((e: unknown) => {if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "无法读取学生");}).finally(() => {if (!controller.signal.aborted) setLoading(false);});
    return () => controller.abort();
  },[]);
  useEffect(() => {
    setUploads([]); if (!studentId) return;
    const controller = new AbortController(); setLoading(true);
    learningRequest<LearningUpload[]>(`/api/v1/uploads?studentId=${encodeURIComponent(studentId)}`,{signal:controller.signal}).then(setUploads).catch((e: unknown) => {if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "无法读取图片");}).finally(() => {if (!controller.signal.aborted) setLoading(false);});
    return () => controller.abort();
  },[studentId]);
  async function perform(action: () => Promise<unknown>, message: string) {
    setBusy(true);setError("");setNotice("");
    try {await action();setUploads(await learningRequest<LearningUpload[]>(`/api/v1/uploads?studentId=${encodeURIComponent(studentId)}`));setNotice(message);}
    catch(e) {setError(e instanceof Error ? e.message : "操作失败");}
    finally {setBusy(false);}
  }
  async function readImages(): Promise<string[]> {
    if (!files.length) throw new Error("请选择图片");
    if (files.some((file) => file.size > 5*1024*1024)) throw new Error("每张图片不能超过5MB");
    if (files.reduce((total,file) => total+file.size,0) > 5.5*1024*1024) throw new Error("本批图片总大小不能超过5.5MB，请分批上传");
    return Promise.all(files.map((file) => new Promise<string>((resolve,reject) => {const reader = new FileReader();reader.onload = () => resolve(String(reader.result));reader.onerror = () => reject(new Error("图片读取失败"));reader.readAsDataURL(file);})));
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = event.currentTarget;
    await perform(async () => {
      const images = await readImages();
      await learningRequest("/api/v1/uploads",{method:"POST",body:JSON.stringify({studentId,subject,classification,images})});
      setFiles([]);form.reset();
    },"图片已保存。分类后可在错题本或作业中继续处理。");
  }
  async function rotate(upload: LearningUpload,imageId: string,dataUrl: string) {
    await perform(async () => {
      const image = new Image(); image.src = dataUrl; await image.decode();
      const canvas = document.createElement("canvas"); canvas.width = image.naturalHeight;canvas.height = image.naturalWidth;
      const context = canvas.getContext("2d"); if (!context) throw new Error("浏览器不支持图片旋转");
      context.translate(canvas.width/2,canvas.height/2);context.rotate(Math.PI/2);context.drawImage(image,-image.naturalWidth/2,-image.naturalHeight/2);
      const mime = dataUrl.startsWith("data:image/jpeg;") ? "image/jpeg" : dataUrl.startsWith("data:image/webp;") ? "image/webp" : "image/png";
      let rotated = canvas.toDataURL(mime,0.9);
      for (let quality = 0.8; rotated.length > 6_990_000 && quality >= 0.3; quality -= 0.1) rotated = canvas.toDataURL("image/jpeg",quality);
      if (rotated.length > 6_990_000) throw new Error("旋转后的图片超过5MB，请缩小图片后重新上传");
      await learningRequest(`/api/v1/uploads/${upload.id}/images/${imageId}`,{method:"PUT",body:JSON.stringify({image:rotated})});
    },"图片已顺时针旋转90°。");
  }
  return <>
    <Feedback error={error} notice={notice}/>
    <section className="auth-card"><label>当前学生<select value={studentId} disabled={busy} onChange={(e) => {setStudentId(e.target.value);setSubject(students.find((s) => s.id === e.target.value)?.subjects[0] ?? "");setError("");setNotice("");}}><option value="">请选择学生</option>{students.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
      {!loading && !students.length && <p>还没有关联的学生，请先到学生档案创建或关联。</p>}
      {student && <form className="auth-form" onSubmit={submit}><fieldset disabled={busy || !subject}>
        <label>学科<select value={subject} onChange={(e) => setSubject(e.target.value)}>{student.subjects.map((s) => <option key={s} value={s}>{subjectLabels[s] ?? s}</option>)}</select></label>
        <label>用途<select value={classification} onChange={(e) => setClassification(e.target.value as UploadClassification)}><option value="mistake">错题</option><option value="homework">作业</option></select></label>
        <label>学习图片<input name="images" type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={(e) => setFiles(Array.from(e.target.files ?? []))}/></label>
        <p className="auth-hint">支持PNG、JPEG和WebP，每张最多5MB；同一学生不能重复上传相同图片。拍照后可在下方旋转。</p>
        <button className="auth-button auth-primary" disabled={!files.length} type="submit">{busy ? "正在保存…" : "保存图片"}</button>
      </fieldset></form>}
    </section>
    {loading && <p role="status">正在读取图片记录…</p>}
    {!loading && studentId && !uploads.length && <p className="auth-card">暂无图片记录。选择照片开始整理。</p>}
    {uploads.map((upload) => <section key={upload.id} className="auth-card">
      <div className="auth-card-heading"><h2>{subjectLabels[upload.subject] ?? upload.subject} · {upload.classification === "mistake" ? "错题" : "作业"}</h2><span className="auth-badge">{statusLabels[upload.status]}</span></div>
      <p className="auth-hint">{new Date(upload.createdAt).toLocaleString("zh-CN")} · 记录 {upload.id}</p>{upload.returnReason && <p role="status">退回原因：{upload.returnReason}</p>}
      <div style={{display:"flex",gap:16,flexWrap:"wrap"}}>{upload.images.map((image,index) => <figure key={image.id} style={{margin:0,maxWidth:240}}><img src={image.dataUrl} alt={`学习图片 ${index+1}`} style={{maxWidth:"100%",maxHeight:240,objectFit:"contain"}}/><figcaption className="auth-actions"><button disabled={busy || ["processing","review"].includes(upload.status)} className="auth-button" onClick={() => void rotate(upload,image.id,image.dataUrl)}>旋转90°</button><button disabled={busy || ["processing","review"].includes(upload.status)} className="auth-button auth-danger" onClick={() => {if (window.confirm("删除这张图片？历史来源快照会继续保留。")) void perform(() => learningRequest(`/api/v1/uploads/${upload.id}/images/${image.id}`,{method:"DELETE",body:"{}"}),"图片已删除。");}}>删除图片</button></figcaption></figure>)}</div>
      <div className="auth-actions">
        {!["processing","review"].includes(upload.status) && <><button disabled={busy} className="auth-button" onClick={() => void perform(() => learningRequest(`/api/v1/uploads/${upload.id}/classify`,{method:"POST",body:JSON.stringify({classification,subject:subject || upload.subject})}),"已分类，可前往对应模块处理。")}>按当前用途与学科分类</button><button className="auth-button" disabled={busy || !files.length} onClick={() => void perform(async () => learningRequest(`/api/v1/uploads/${upload.id}/append`,{method:"POST",body:JSON.stringify({images:await readImages()})}),"图片已追加。")}>追加所选图片</button><button className="auth-button auth-danger" disabled={busy} onClick={() => {if (window.confirm("删除整批上传记录？已经取得的来源快照不会被删除。")) void perform(() => learningRequest(`/api/v1/uploads/${upload.id}`,{method:"DELETE",body:"{}"}),"上传记录已删除。");}}>删除记录</button></>}
      </div>
    </section>)}
  </>;
}
