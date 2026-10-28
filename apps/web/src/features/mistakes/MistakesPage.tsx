"use client";

import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { QuestionSplitter } from "./QuestionSplitter";
import { findQuestionUpload, intakeQuestionCrops, type QuestionIntakeEntry } from "./question-intake";
import type { LearningOverview, LearningUpload, MistakeDetail, MistakeItem, MistakeRegion, MistakeUploadSummary } from "@ai-tutor/shared";
import { LearningShell } from "../learning/LearningShell";
import { learningRequest } from "../learning/api";
import { Feedback } from "../auth/AuthShell";
import "./mistakes.css";

const labels: Record<string,string> = {chinese:"语文",math:"数学",english:"英语",physics:"物理",chemistry:"化学",biology:"生物",history:"历史",geography:"地理",politics:"政治",pending:"待审核",confirmed:"已确认",rejected:"已退回",staged:"待提交",processing:"分析中",review:"审核中",completed:"已完成",returned:"已退回"};
const actionLabels: Record<string,string> = {created:"建立错题",analysis_started:"开始分析",analysis_completed:"分析完成",analysis_failed:"分析未完成",edited:"老师编辑",confirmed:"审核确认",rejected:"审核退回",returned:"退回",review_completed:"审核完成",reanalysis_started:"开始重新分析",reanalyzed:"重新分析完成",reanalysis_failed:"重新分析未完成",practiced:"练习"};
interface Editor { question:string;answer:string;rootCause:string;knowledgePoints:string;subject:string;grade:string;regions:string; }

export function MistakesPage() {
  const [overview,setOverview]=useState<LearningOverview|null>(null);
  const [studentId,setStudentId]=useState("");
  const [subject,setSubject]=useState("");
  const [status,setStatus]=useState("");
  const [items,setItems]=useState<MistakeItem[]>([]);
  const [uploads,setUploads]=useState<LearningUpload[]>([]);
  const [pending,setPending]=useState<MistakeUploadSummary[]>([]);
  const [selected,setSelected]=useState<MistakeDetail|null>(null);
  const [editor,setEditor]=useState<Editor|null>(null);
  const [manualUpload,setManualUpload]=useState("");
  const [manualImages,setManualImages]=useState<string[]>([]);
  const [practiceNotes,setPracticeNotes]=useState("");
  const [teacherNote,setTeacherNote]=useState("");
  const [returnReason,setReturnReason]=useState("");
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const [saving,setBusy]=useState(false);
  const [splitBusy,setSplitBusy]=useState(false);
  const [reading,setReading]=useState(false);
  const [splitQueue,setSplitQueue]=useState<QuestionIntakeEntry[]|null>(null);
  const [splitOriginals,setSplitOriginals]=useState<string[]|null>(null);
  const inputRef=useRef<HTMLInputElement>(null);
  const readVersion=useRef(0);
  const busy=saving||splitBusy||reading;
  const student=overview?.students.find(s=>s.id===studentId);
  const isAdmin=overview?.user.roles.some(role=>role.name==="administrator")??false;
  const canTeach=isAdmin||!!(overview?.staff?.studentIds.includes(studentId));
  const canTeachSelected=!!selected&&(isAdmin||!!(overview?.staff?.studentIds.includes(selected.studentId)&&overview.staff.subjects.some(s=>s===selected.subject)));
  const refresh=useCallback(async()=>{
    const query=new URLSearchParams();if(studentId)query.set("studentId",studentId);if(subject)query.set("subject",subject);if(status)query.set("status",status);
    const [nextItems,nextUploads,nextPending]=await Promise.all([learningRequest<MistakeItem[]>(`/api/v1/mistakes?${query}`),studentId?learningRequest<LearningUpload[]>(`/api/v1/uploads?studentId=${encodeURIComponent(studentId)}`):Promise.resolve([]),learningRequest<MistakeUploadSummary[]>("/api/v1/mistakes/pending-reviews")]);
    setItems(nextItems);setUploads(nextUploads.filter(u=>u.classification==="mistake"));setPending(nextPending);
  },[studentId,subject,status]);
  useEffect(()=>{let live=true;void learningRequest<LearningOverview>("/api/v1/learning/me").then(data=>{if(live){setOverview(data);setStudentId(data.students[0]?.id??"");}}).catch(failure=>{if(live)setError(failure instanceof Error?failure.message:"加载失败");});return()=>{live=false;};},[]);
  useEffect(()=>{void refresh().catch(failure=>setError(failure instanceof Error?failure.message:"加载失败"));},[refresh]);
  async function perform(action:()=>Promise<void>,message:string) {
    if(busy)return;setBusy(true);setError("");setNotice("");let failed=false;
    try{await action();setNotice(message);}catch(failure){failed=true;setError(failure instanceof Error?failure.message:"操作失败");}
    finally{try{await refresh();}catch(failure){if(!failed)setError(failure instanceof Error?failure.message:"刷新失败，请手动刷新列表");}setBusy(false);}
  }
  async function open(id:string) {const detail=await learningRequest<MistakeDetail>(`/api/v1/mistakes/${encodeURIComponent(id)}`);setSelected(detail);setEditor({question:detail.question,answer:detail.answer,rootCause:detail.rootCause,knowledgePoints:detail.knowledgePoints.join("、"),subject:detail.subject,grade:detail.grade,regions:JSON.stringify(detail.regions,null,2)});setManualUpload("");setTeacherNote("");setReturnReason("");}
  function resetDraft() {
    readVersion.current++;setManualImages([]);setSplitQueue(null);setSplitOriginals(null);
    if(inputRef.current)inputRef.current.value="";
  }
  async function readFiles(event:ChangeEvent<HTMLInputElement>) {
    const files=Array.from(event.target.files??[]);const version=++readVersion.current;
    setError("");setNotice("");setManualImages([]);setSplitQueue(null);setSplitOriginals(null);setReading(true);
    try{
      if(files.length>9)throw new Error("每批最多选择9张图片，请分批处理");
      if(files.reduce((sum,file)=>sum+file.size,0)>5.5*1024*1024)throw new Error("原图总大小不能超过5.5MB，请分批处理");
      const images=await Promise.all(files.map(file=>new Promise<string>((resolve,reject)=>{
        if(!["image/jpeg","image/png","image/webp"].includes(file.type)||file.size>5*1024*1024){reject(new Error("请选择5MB以内的JPEG、PNG或WebP图片"));return;}
        const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.onerror=()=>reject(new Error("读取图片失败"));reader.readAsDataURL(file);
      })));
      if(version===readVersion.current)setManualImages(images);
    }catch(failure){if(version===readVersion.current)setError(failure instanceof Error?failure.message:"读取图片失败");}
    finally{if(version===readVersion.current)setReading(false);}
  }
  async function saveDraft() {
    const createUpload=async(images:string[])=>learningRequest<LearningUpload>("/api/v1/uploads",{method:"POST",body:JSON.stringify({studentId,subject:subject||student?.subjects[0],classification:"mistake",images})});
    if(splitQueue){
      const scope={studentId,subject:subject||student?.subjects[0]||""};
      const currentUpload=async(id:string,image:string)=>{
        const upload=await learningRequest<LearningUpload>(`/api/v1/uploads/${encodeURIComponent(id)}`);
        if(findQuestionUpload([upload],scope,image)!==id)throw new Error("已保存题图的学生、科目或图片已改变，请返回原图重新切分");
        if(upload.status==="returned")throw new Error("此题已退回，请在下方重新提交并检查老师的说明");
        return upload;
      };
      const created=await intakeQuestionCrops(splitQueue,{
        upload:async(image)=>{const upload=await createUpload([image]);setUploads(current=>[upload,...current]);return upload.id;},
        recoverUpload:async(image)=>findQuestionUpload(await learningRequest<LearningUpload[]>(`/api/v1/uploads?studentId=${encodeURIComponent(studentId)}`),scope,image),
        existing:async(id,image)=>{
          const upload=await currentUpload(id,image);
          const items=await learningRequest<MistakeItem[]>(`/api/v1/mistakes/uploads/${encodeURIComponent(id)}?revision=${encodeURIComponent(upload.revision)}`);
          return items.filter(item=>item.studentId===scope.studentId&&item.subject===scope.subject&&item.uploadId===id&&item.status!=="rejected"&&item.images.length===1&&item.images[0]!.dataUrl===image);
        },
        analyze:async(id,image)=>{
          const upload=await currentUpload(id,image);
          return learningRequest<MistakeItem[]>("/api/v1/mistakes/submit",{method:"POST",body:JSON.stringify({uploadId:id,revision:upload.revision})});
        },
        onProgress:setSplitQueue,
      });
      resetDraft();if(created[0])await open(created[0].id);
    }else{
      const upload=await createUpload(manualImages);resetDraft();await submitUpload(upload.id);
    }
  }
  async function submitUpload(id:string) {const created=await learningRequest<MistakeItem[]>("/api/v1/mistakes/submit",{method:"POST",body:JSON.stringify({uploadId:id})});if(created[0])await open(created[0].id);}
  function editField(field:keyof Editor,value:string){setEditor(current=>current?{...current,[field]:value}:current);}
  async function saveEditor(){if(!editor)return;const regions:unknown=JSON.parse(editor.regions);const body={...editor,regions,knowledgePoints:editor.knowledgePoints.split(/[、,，\n]/).map(s=>s.trim()).filter(Boolean)};if(manualUpload){const created=await learningRequest<MistakeItem>("/api/v1/mistakes",{method:"POST",body:JSON.stringify({...body,uploadId:manualUpload})});await open(created.id);}else if(selected){await learningRequest(`/api/v1/mistakes/${selected.id}`,{method:"PATCH",body:JSON.stringify({...body,version:selected.version})});await open(selected.id);}}
  return <LearningShell title="错题本 · 找到原因，再练一次"><div className="mistakes-workspace"><Feedback error={error} notice={notice}/>
    <section className="auth-card"><h2>我的错题</h2><div className="mistake-filters"><label>学生<select value={studentId} disabled={busy} onChange={e=>{resetDraft();setStudentId(e.target.value);setSubject("");setSelected(null);setEditor(null);}}><option value="">全部可见学生</option>{overview?.students.map(s=><option key={s.id} value={s.id}>{s.name} · {s.grade}</option>)}</select></label><label>科目<select value={subject} disabled={busy} onChange={e=>{resetDraft();setSubject(e.target.value);}}><option value="">全部科目</option>{student?.subjects.map(s=><option key={s} value={s}>{labels[s]??s}</option>)}</select></label><label>审核状态<select value={status} onChange={e=>setStatus(e.target.value)}><option value="">全部状态</option>{["pending","confirmed","rejected"].map(s=><option value={s} key={s}>{labels[s]}</option>)}</select></label><button disabled={busy} className="auth-button" onClick={()=>void perform(refresh,"列表已更新")}>刷新</button></div></section>
    <section className="auth-card"><h2>上传错题图片</h2>
      <p>一张照片有多道题？先按题切分，检查题干、配图和批改是否完整，再勾选要保留的错题。每道题会单独保存、分析，老师确认后才能练习。</p>
      <div className="auth-form">
        <label>选择图片<input ref={inputRef} disabled={busy} type="file" multiple accept="image/jpeg,image/png,image/webp" onChange={e=>void readFiles(e)}/></label>
        <p className="auth-hint">支持 JPEG、PNG、WebP，每张最多5MB，每批最多9张原图、合计5.5MB。AI 会识别题目区域，不会自动判断是否做错，请自行勾选。</p>
        {reading&&<p role="status">正在读取图片…</p>}
        <div className="mistake-images">{manualImages.map((image,i)=><img key={`${i}:${image.length}`} src={image} alt={`${splitQueue?"待录入单题裁图":"待上传错题原图"} ${i+1}`}/>)}</div>
        {!splitQueue&&manualImages.length>0&&<QuestionSplitter key={`${studentId}:${subject}`} images={manualImages} studentId={studentId} subject={subject||student?.subjects[0]||""} disabled={saving||reading} onBusyChange={setSplitBusy} onApply={images=>{setSplitOriginals(manualImages);setManualImages(images);setSplitQueue(images.map(image=>({image,completed:false})));setNotice(`已准备 ${images.length} 张单题图片，确认后将逐题保存和分析。`);}}/>}
        {splitQueue&&<><p role="status">已完成 {splitQueue.filter(entry=>entry.completed).length} / {splitQueue.length} 道题。每道题对应一条独立上传，不会重新合并。</p><button type="button" disabled={busy} className="auth-button" onClick={()=>{setManualImages(splitOriginals??[]);setSplitOriginals(null);setSplitQueue(null);setError("");setNotice("已返回原图；已经保存到下方列表的记录不会删除。");}}>返回原图重新切分</button></>}
        <button type="button" onClick={()=>void perform(saveDraft,splitQueue?"各题已分别保存和分析，等待老师审核":"图片已分析，等待老师审核")} className="auth-button auth-primary" disabled={busy||!studentId||!student?.subjects.length||!manualImages.length}>{busy?"正在处理，请勿重复提交…":splitQueue?splitQueue.some(entry=>entry.uploadId)?"继续录入未完成题目":"逐题保存并分析":"直接上传并分析原图"}</button>
      </div>
      <ul className="mistake-upload-list">{uploads.map(u=><li key={u.id}><span>{labels[u.subject]??u.subject} · {new Date(u.createdAt).toLocaleString("zh-CN")} · {labels[u.status]} · {u.images.length} 张</span><div className="auth-actions">{["staged","processing"].includes(u.status)&&<button className="auth-button" disabled={busy} onClick={()=>void perform(()=>submitUpload(u.id),"已提交审核")}>提交分析</button>}{canTeach&&["staged","processing","review"].includes(u.status)&&<button className="auth-button" disabled={busy} onClick={()=>{setSelected(null);setManualUpload(u.id);setEditor({question:"",answer:"",rootCause:"",knowledgePoints:"",subject:u.subject,grade:student?.grade??"",regions:JSON.stringify(u.images.map(image=>({imageId:image.id})),null,2)});}}>手动补录</button>}{u.status==="returned"&&<button className="auth-button" disabled={busy} onClick={()=>void perform(async()=>{await learningRequest(`/api/v1/uploads/${u.id}/classify`,{method:"POST",body:JSON.stringify({classification:"mistake",subject:u.subject})});await submitUpload(u.id);},"已重新提交分析")}>重新提交原图</button>}{canTeach&&["review","returned"].includes(u.status)&&<button className="auth-button" disabled={busy} onClick={()=>void perform(async()=>{await learningRequest(`/api/v1/mistakes/uploads/${u.id}/complete`,{method:"POST",body:"{}"});},"该上传审核已完成")}>完成此上传审核</button>}</div>{u.returnReason&&<p>退回原因：{u.returnReason}</p>}</li>)}</ul></section>
    {pending.length>0&&<section className="auth-card"><h2>教职审核队列</h2><ul>{pending.map(p=><li key={p.id}>{overview?.students.find(s=>s.id===p.studentId)?.name??p.studentId} · {labels[p.subject]} · 待审核 {p.pendingCount} 条 <button className="auth-button" disabled={busy} onClick={()=>void perform(async()=>{const details=await learningRequest<MistakeDetail[]>(`/api/v1/mistakes/uploads/${p.id}`);const first=details.find(i=>i.status==="pending");if(first)await open(first.id);},"已打开待审核错题")}>开始审核</button></li>)}</ul></section>}
    <div className="mistake-columns"><section className="auth-card"><h2>错题记录 <small>{items.length} 条</small></h2>{items.length===0&&<p>没有符合筛选条件的错题。选择学生并上传图片，或切换审核状态。</p>}<div className="mistake-list">{items.map(entry=><button key={entry.id} className={`mistake-entry${selected?.id===entry.id?" selected":""}`} disabled={busy} onClick={()=>void perform(()=>open(entry.id),"")}><span className={`mistake-status ${entry.status}`}>{labels[entry.status]}</span><strong>{entry.question||entry.rootCause}</strong><span>{labels[entry.subject]??entry.subject} · {new Date(entry.createdAt).toLocaleDateString("zh-CN")}</span><span>{entry.rootCause}</span></button>)}</div></section>
      <section className="auth-card mistake-detail"><h2>{manualUpload?"手动补录错题":selected?"错题详情":"选择一道错题"}</h2>{selected&&<><div className="mistake-images">{selected.images.map((image,i)=><a key={image.id} href={image.dataUrl} target="_blank" rel="noreferrer"><img src={image.dataUrl} alt={`错题原始图片 ${i+1}`}/></a>)}</div><p><span className={`mistake-status ${selected.status}`}>{labels[selected.status]}</span> {labels[selected.subject]??selected.subject} · {selected.grade}</p><h3>题目</h3><p className="mistake-preserve">{selected.question||"尚未录入题干"}</p><h3>错误根因</h3><p className="mistake-root-cause">{selected.rootCause}</p><details><summary>查看答案与知识点</summary><p className="mistake-preserve">{selected.answer||"请老师补充答案"}</p><p>{selected.knowledgePoints.join("、")}</p></details></>}
      {editor&&(canTeachSelected||manualUpload&&canTeach)&&<form className="auth-form" onSubmit={e=>{e.preventDefault();void perform(saveEditor,"错题内容已保存");}}><h3>{manualUpload?"补录内容":"老师编辑"}</h3>{([['question','题目'],['answer','答案与步骤'],['rootCause','错误根因'],['knowledgePoints','知识点（用顿号分隔）'],['grade','年级']] as const).map(([field,label])=><label key={field}>{label}<textarea value={editor[field]} disabled={busy||selected?.status==="rejected"} required={field==="rootCause"} onChange={e=>editField(field,e.target.value)}/></label>)}<label>科目<select value={editor.subject} disabled={busy||selected?.status==="rejected"} onChange={e=>editField("subject",e.target.value)}>{(overview?.students.find(s=>s.id===(selected?.studentId??studentId))?.subjects??[]).filter(s=>isAdmin||overview?.staff?.subjects.includes(s)).map(s=><option key={s} value={s}>{labels[s]}</option>)}</select></label><details><summary>图片分组 / 裁剪区域</summary><p>图片 ID 必须属于原始上传。可填写 boundingBox: {"{x1,y1,x2,y2}"}（原图整数坐标）；不同错题不能复用重叠区域。</p><label>来源区域 JSON<textarea rows={6} value={editor.regions} onChange={e=>editField("regions",e.target.value)} disabled={busy||selected?.status==="rejected"}/></label></details><button className="auth-button auth-primary" disabled={busy||selected?.status==="rejected"}>保存错题内容</button></form>}
      {selected&&canTeachSelected&&selected.status!=="rejected"&&<div className="auth-form"><label>教师补充（供 AI 重新分析）<textarea value={teacherNote} onChange={e=>setTeacherNote(e.target.value)}/></label><button disabled={busy} className="auth-button" onClick={()=>void perform(async()=>{await learningRequest(`/api/v1/mistakes/${selected.id}/reanalyze`,{method:"POST",body:JSON.stringify({teacherDescription:teacherNote})});await open(selected.id);},"根因已重新分析")}>根据原图重新分析</button>{selected.status==="pending"&&<button disabled={busy} className="auth-button auth-primary" onClick={()=>void perform(async()=>{await learningRequest(`/api/v1/mistakes/${selected.id}/review`,{method:"POST",body:JSON.stringify({status:"confirmed"})});await open(selected.id);},"已确认，可开始练习")}>确认这道错题</button>}<label>退回原因<textarea value={returnReason} onChange={e=>setReturnReason(e.target.value)}/></label><button disabled={busy||!returnReason.trim()} className="auth-button auth-danger" onClick={()=>void perform(async()=>{await learningRequest(`/api/v1/mistakes/${selected.id}${selected.status==="pending"?"/review":"/return"}`,{method:"POST",body:JSON.stringify(selected.status==="pending"?{status:"rejected",rootCause:returnReason}:{reason:returnReason})});await open(selected.id);},"已退回，图片和历史记录仍保留")}>退回给学生</button></div>}
      {selected&&<><h3>练习记录</h3>{selected.status==="confirmed"?<div className="auth-form"><p>先独立重做，再如实记录结果。</p><label>本次练习笔记<textarea value={practiceNotes} onChange={e=>setPracticeNotes(e.target.value)}/></label><div className="auth-actions">{[true,false].map(correct=><button disabled={busy} key={String(correct)} className="auth-button" onClick={()=>void perform(async()=>{await learningRequest(`/api/v1/mistakes/${selected.id}/practices`,{method:"POST",body:JSON.stringify({isCorrect:correct,notes:practiceNotes})});setPracticeNotes("");await open(selected.id);},"本次练习已记录")}>{correct?"这次做对了":"还需要再练"}</button>)}</div></div>:<p>{selected.status==="rejected"?"这道题已退回，请查看原因并重新上传。":"老师确认后可以记录练习。"}</p>}<ol>{selected.practices.map(p=><li key={p.id}>{new Date(p.createdAt).toLocaleString("zh-CN")} · {p.isCorrect?"正确":"仍有错误"}{p.notes&&` · ${p.notes}`}</li>)}</ol><details><summary>处理与审核历史</summary><ol className="mistake-history">{selected.logs.map(log=><li key={log.id}><strong>{actionLabels[log.action]??log.action}</strong><time>{new Date(log.createdAt).toLocaleString("zh-CN")}</time><p className="mistake-preserve">{log.details}</p></li>)}</ol></details></>}
      </section></div></div></LearningShell>;
}
