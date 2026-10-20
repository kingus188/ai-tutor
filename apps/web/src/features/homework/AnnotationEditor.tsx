"use client";

import { useState } from "react";
import type { HomeworkAnnotation, HomeworkImage } from "@ai-tutor/shared";
import { learningRequest } from "../learning/api";

type Mark={id:string;batchId:string;type:'pen'|'text'|'check';x:number;y:number;scale:number;text?:string;points?:{x:number;y:number}[]};
export function AnnotationEditor({homeworkId,image,annotation,canEdit,onSaved}:{homeworkId:string;image:HomeworkImage;annotation?:HomeworkAnnotation;canEdit:boolean;onSaved:()=>void}){
  const [marks,setMarks]=useState<Mark[]>(()=>annotation?JSON.parse(annotation.documentJson).marks:[]);
  const [token,setToken]=useState(annotation?.editToken);
  const [selected,setSelected]=useState('');
  const [tool,setTool]=useState<'select'|'pen'|'text'|'check'>('select');
  const [label,setLabel]=useState('');
  const [drawing,setDrawing]=useState<string|null>(null);
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  const [batchId]=useState(()=>crypto.randomUUID());
  const active=marks.find(x=>x.id===selected);
  async function save(){setSaving(true);setError('');try{const result=await learningRequest<HomeworkAnnotation>(`/api/v1/homework/${homeworkId}/annotations`,{method:'POST',body:JSON.stringify({sourceImageId:image.id,baseEditToken:token,documentJson:JSON.stringify({version:1,marks})})});setToken(result.editToken);onSaved();}catch(e){setError(e instanceof Error?e.message:'保存失败');}finally{setSaving(false);}}
  return <section className="auth-card"><h4>原图批注</h4>{canEdit&&<><div className="auth-actions">{(['select','pen','check','text'] as const).map((value,i)=><button className="auth-button" type="button" key={value} aria-pressed={tool===value} onClick={()=>setTool(value)}>{['选择','画笔','勾选','文字'][i]}</button>)}<label>文字<input className="auth-input" value={label} onChange={e=>setLabel(e.target.value)} maxLength={200}/></label></div><p>在图片上绘制或添加标记。选择已有标记后可调整位置、大小或删除。</p></>}
    <div style={{position:'relative',width:'100%',maxWidth:720,touchAction:canEdit?'none':'auto'}}>
      {/* Immutable original remains separate from the authoritative annotation document. */}
      <img src={image.dataUrl} alt="学生提交原图" style={{display:'block',width:'100%'}}/>
      <svg role="img" aria-label="作业批注图层" viewBox="0 0 1000 1000" preserveAspectRatio="none" style={{position:'absolute',inset:0,width:'100%',height:'100%'}} onPointerDown={e=>{
        if(!canEdit||tool==='select')return;e.currentTarget.setPointerCapture(e.pointerId);const rect=e.currentTarget.getBoundingClientRect(),x=(e.clientX-rect.left)/rect.width*1000,y=(e.clientY-rect.top)/rect.height*1000;
        if(tool==='text'&&!label.trim())return;
        const id=crypto.randomUUID();setMarks(current=>[...current,{id,batchId,type:tool,x,y,scale:1,text:tool==='text'?label:undefined,points:tool==='pen'?[{x:0,y:0}]:undefined}]);setSelected(id);if(tool==='pen')setDrawing(id);
      }} onPointerMove={e=>{if(!drawing)return;const rect=e.currentTarget.getBoundingClientRect(),x=(e.clientX-rect.left)/rect.width*1000,y=(e.clientY-rect.top)/rect.height*1000;setMarks(current=>current.map(m=>m.id===drawing?{...m,points:[...(m.points??[]),{x:x-m.x,y:y-m.y}]}:m));}} onPointerUp={()=>setDrawing(null)} onPointerCancel={()=>setDrawing(null)}>
        {marks.map(mark=><g key={mark.id} transform={`translate(${mark.x??0} ${mark.y??0}) scale(${mark.scale??1})`} onPointerDown={e=>{if(tool==='select'&&canEdit){e.stopPropagation();setSelected(mark.id);}}} style={{cursor:canEdit?'pointer':'default'}} fill="none" stroke={selected===mark.id?'#2563eb':'#dc2626'} strokeWidth="5">{mark.type==='pen'?<polyline points={mark.points?.map(p=>`${p.x},${p.y}`).join(' ')} strokeLinecap="round" strokeLinejoin="round"/>:mark.type==='check'?<path d="M0 20 L15 40 L50 0"/>:mark.type==='text'?<text fontSize="30" fill={selected===mark.id?'#2563eb':'#dc2626'} stroke="none">{mark.text}</text>:null}</g>)}
      </svg>
    </div>
    {canEdit&&<><div className="auth-actions"><label>标记<select className="auth-input" value={selected} onChange={e=>setSelected(e.target.value)}><option value="">选择标记</option>{marks.map((mark,i)=><option value={mark.id} key={mark.id}>{i+1}. {mark.type} {mark.text}</option>)}</select></label>{active&&<>{(['x','y','scale'] as const).map(field=><label key={field}>{field==='scale'?'大小':field==='x'?'横向位置':'纵向位置'}<input className="auth-input" type="number" value={active[field]??(field==='scale'?1:0)} step={field==='scale'?0.1:5} min={field==='scale'?0.1:undefined} onChange={e=>setMarks(current=>current.map(m=>m.id===selected?{...m,[field]:Number(e.target.value)}:m))}/></label>)}<button className="auth-button" type="button" onClick={()=>{setMarks(current=>current.filter(m=>m.id!==selected));setSelected('');}}>删除标记</button></>}</div><button className="auth-button auth-primary" disabled={saving} type="button" onClick={()=>void save()}>{saving?'正在保存…':'保存当前批注'}</button></>}
    {error&&<p role="alert">{error}。若发生并发冲突，请重新打开作业以加载最新批注。</p>}
  </section>;
}
