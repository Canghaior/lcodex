import React, {useEffect,useRef,useState} from "react";
import {Film} from "lucide-react";
import {openLocal,grid,render,release,single,type Source} from "./local-video.js";
import type {Command,Reply} from "../shared/contracts.js";

type Props={chatId:string; back:()=>void; adopt:(picture:HTMLCanvasElement,note:string)=>void;
  request:(command:Command)=>Promise<Reply|undefined>};
type Output=Awaited<ReturnType<typeof render>>;
function Frame({image}:{image:HTMLCanvasElement}) {
  const slot=useRef<HTMLDivElement>(null);
  useEffect(()=>{slot.current?.replaceChildren(image);},[image]);
  return <div ref={slot} className="frame-slot"/>;
}
function Clip({output}:{output:Output}){
  const slot=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const media=output.output;
    media.controls=true;
    media.setAttribute("controlslist","nodownload noremoteplayback");
    slot.current?.replaceChildren(media);
    return ()=>release(media);
  },[output]);
  return <div ref={slot} className="frame-slot"/>;
}
export function VideoStudio({chatId,back,adopt,request}:Props){
  const [source,setSource]=useState<Source>();
  const [picture,setPicture]=useState<HTMLCanvasElement>();
  const [clip,setClip]=useState<Output>();
  const [start,setStart]=useState(0),[end,setEnd]=useState(0);
  const [caption,setCaption]=useState("");
  const [notice,setNotice]=useState("");
  const [busy,setBusy]=useState(false),[saving,setSaving]=useState(false);
  const active=useRef<AbortController|null>(null);
  const invalid=!source||!Number.isFinite(start)||!Number.isFinite(end)||start<0||start>=end||end>source.duration;
  const duration=end-start;
  useEffect(()=>()=>{active.current?.abort();active.current=null;},[]);
  useEffect(()=>()=>source?.close(),[source]);
  function reset(){setClip(undefined);setNotice("");}
  async function run(action:(signal:AbortSignal)=>Promise<void>){
    if(active.current||saving)return;
    const op=new AbortController();
    active.current=op;reset();setBusy(true);
    const timer=setTimeout(()=>op.abort(),30000);
    try {await action(op.signal);}
    catch(e){
      if(active.current===op)setNotice(op.signal.aborted?"处理已停止，未导出文件。":
        e instanceof Error && /^[\u4e00-\u9fff]/.test(e.message)?e.message:"无法处理画面，请缩短片段或更换素材。");
    }finally{
      clearTimeout(timer);
      if(active.current===op){active.current=null;setBusy(false);}
    }
  }
  function open(files:File[]){
    void run(async signal=>{
      setSource(undefined);setPicture(undefined);
      const input=await openLocal(files,signal);
      try{
        const preview=await single(input,0,signal);
        signal.throwIfAborted();
        setSource(input);setStart(0);setEnd(Math.min(input.duration,8));setPicture(preview);
        setCaption("");
      } catch(e){input.close();throw e;}
    });
  }
  function select(sheet:boolean,transfer:boolean){
    if(!source||invalid)return;
    void run(async signal=>{
      const result=sheet?await grid(source,start,end,signal):await single(source,start,signal);
      signal.throwIfAborted();
      if(!transfer){setPicture(result);return;}
      const position=sheet?"仅根据四格图中标出的采样时间分析，未采样画面无法判断。":
        "仅分析 "+start.toFixed(3)+" 秒处的单帧。";
      adopt(result,position+"没有提供声音。");
    });
  }
  async function save(){
    if(!clip||busy||saving)return;
    setSaving(true);
    try {
      const reply=await request({type:"video-export",chatId,frames:clip.frames});
      setNotice(!reply?.ok?"请另选项目外的新 WebM 文件名。":reply.media?.cancelled?"已取消另存。":"短片已保存。");
    }finally{setSaving(false);}
  }
  return <div className="studio-body local-video">
    <section className="studio-controls">
      <button onClick={back} disabled={saving}>返回图片工作台</button>
      <div className="studio-actions">
        <label>选择本地素材<input aria-label="选择本地素材" type="file" multiple disabled={busy||saving}
          accept="video/webm,video/mp4,image/png,image/jpeg" onChange={e=>{
            const files=Array.from(e.target.files??[]);e.target.value="";if(files.length)open(files);
          }}/></label>
      </div>
      <small>一个 WebM 或 MP4，最长 120 秒，或 1–6 张 PNG、JPEG，每张展示 1 秒。合计最多 48 MiB。</small>
      {source&&<>
        <small>{source.video?"本地视频":source.slides!.length+" 张图片"} · {source.duration.toFixed(3)} 秒</small>
        <fieldset disabled={busy||saving}>
          <legend>截取范围（秒）</legend>
          <label>起点<input type="number" step="0.001" min="0" max={source.duration} value={Number.isFinite(start)?start:""}
            onChange={e=>{reset();setPicture(undefined);setStart(e.target.valueAsNumber);}}/></label>
          <label>终点<input type="number" step="0.001" min="0" max={source.duration} value={Number.isFinite(end)?end:""}
            onChange={e=>{reset();setEnd(e.target.valueAsNumber);}}/></label>
        </fieldset>
        {invalid?<small role="alert">请将起点和终点设在素材内，且终点大于起点。</small>:
          <div className="frame-actions">
            <button disabled={busy||saving} onClick={()=>select(false,false)}>预览起点</button>
            <button disabled={busy||saving} onClick={()=>select(false,true)}>取起点帧</button>
            <button disabled={busy||saving} onClick={()=>select(true,true)}>取四格图</button>
          </div>}
        <input aria-label="短片字幕" placeholder="短片字幕（可选）" maxLength={60} value={caption} disabled={busy||saving}
          onChange={e=>{reset();setCaption(e.target.value);}}/>
        {busy?<button onClick={()=>active.current?.abort()}>停止处理</button>:
          <button className="primary-button" disabled={invalid||duration<0.125||duration>8||saving}
            onClick={()=>void run(async signal=>{
              const result=await render(source,start,end,caption.trim(),signal,
                ms=>setNotice("已编码 "+(ms/1000).toFixed(3)+" 秒，完成后逐帧检查。"));
              if(signal.aborted){release(result.output);signal.throwIfAborted();}
              setClip(result);setNotice("已检查 "+result.frames.length+" 帧 · "+result.output.duration.toFixed(3)+" 秒");
            })}>制作静音短片</button>}
        {clip&&<button disabled={saving} onClick={()=>void save()}>另存 WebM</button>}
      </>}
      {notice&&<div role="status" className="studio-notice">{notice}</div>}
    </section>
    <section className="studio-preview">
      <div className="studio-stage">{clip?<Clip output={clip}/>:picture?<Frame image={picture}/>:
        <div><Film size={32}/><p>{source?"预览所选起点":"在本机取帧或制作短片"}</p></div>}</div>
      <small>取帧后可裁剪和遮挡。仅在确认发送后上传图片和描述，原视频和声音不会发送。</small>
      <small>静音 WebM · 640 × 360 · 每秒 8 帧 · 0.125–8 秒，按完整帧向下取整。输出上限 8 MiB，仅使用本机画面。</small>
    </section>
  </div>;
}
