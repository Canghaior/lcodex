import React, { useEffect, useMemo, useRef, useState } from "react";
import { analyzePixels } from "../shared/measure.js";
import { ImagePlus, X } from "lucide-react";
import { MAX_PNG, MEDIA_LABEL, isVision, mediaRates, mediaReserve, type MediaMode } from "../shared/media.js";
import type { AppState, Command, Reply } from "../shared/contracts.js";
import { ImagePreview, rasterize } from "./ImagePreview.js";
import { ScreenshotComparison } from "./ScreenshotComparison.js";
import { providerProfile } from "../shared/providers.js";
import { taskHeadroom } from "../shared/execution.js";
import "./image-studio.css";
const VideoStudio=React.lazy(()=>import("./VideoStudio.js").then(m=>({default:m.VideoStudio})));

export type StudioTarget = { chatId: string; file?: File; messageId?: string };
function LocalMeasurements({ picture }: { picture: HTMLCanvasElement }) {
  const [open,setOpen]=useState(false);
  const result=useMemo(()=>{
    if (!open) return;
    const {width,height}=picture;
    const ctx=picture.getContext("2d");
    if (ctx) return analyzePixels(ctx.getImageData(0,0,width,height).data,width,height,"rgba");
  },[open,picture]);
  return <details className="local-measure" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>测量布局和配色 <small>仅在本机计算</small></summary>
    {open && (result ? <>
      <div className="sample-colors">{result.colors.map(c=><span key={c}><i style={{backgroundColor:c}}/>{c}</span>)}</div>
      <div className="media-text" tabIndex={0}>{result.text}</div>
    </> : <small>没有识别到足够大的纯色色块。可尝试裁剪界面区域。</small>)}
  </details>;
}
type Props = { target: StudioTarget; state: AppState; close: () => void; setup: () => void;
  adoptDifference: (text:string)=>Promise<boolean>;
  request: (command: Command) => Promise<Reply | undefined>; errorText: (code: string) => string };

export function ImageStudio({ target, state, close, setup, request, errorText, adoptDifference }: Props) {
  const { chatId } = target;
  const { provider } = state;
  const profile = providerProfile(provider);
  const deepseek = provider === "deepseek";
  const dialog = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<MediaMode>(target.messageId ? "edit" : "view");
  const [description, setDescription] = useState("");
  const [comparing,setComparing] = useState(false);
  const [video,setVideo]=useState(false);
  const [sampleNote,setSampleNote]=useState("");
  const [notice, setNotice] = useState(""), [loading, setLoading] = useState(false), [sending, setSending] = useState(false);
  const [picture, setPicture] = useState<HTMLCanvasElement>(), [original, setOriginal] = useState<HTMLCanvasElement>();
  const [result, setResult] = useState<string>();
  const busy = sending || loading;
  const chat = state.chats.find(c => c.id === chatId);
  const allowed = !!chat && ["idle", "ended"].includes(chat.execution) && !chat.changes.some(c => ["pending", "needs-reconcile"].includes(c.status));
  const ready = state.runtime.ready && state.budget.configured;
  const forecast = mode==="code" && ready && !state.budget.amountUncapped && !state.budget.pending && !state.budget.error
    ? taskHeadroom(state.budget.limit,state.budget.committed,mediaReserve(mode,provider)) : undefined;
  const hint = mode === "view" ? "想了解图中的什么？留空可直接描述。" : mode === "code" ?
    "例如：按图调整首页导航，保留登录逻辑。先提取需求，再确认代码任务。" :
    mode === "generate" ? "描述画面主体、构图、光线和风格…" : "描述想改变的部分和需要保留的细节…";
  async function load(file: File, id?: string) {
    setLoading(true); setNotice(""); setPicture(undefined); setOriginal(undefined); setResult(undefined); setSampleNote("");
    try {
      const decoded = await rasterize(file);
      setPicture(decoded); setOriginal(decoded); setResult(id);
    } catch (error) { setNotice(error instanceof Error ? error.message : "图片读取失败"); }
    finally { setLoading(false); }
  }
  async function show(id: string) {
    setLoading(true);
    const reply = await request({ type: "media-read", chatId, messageId: id });
    if (!reply?.ok || !reply.media?.png) { setLoading(false); setNotice("无法读取图片，请检查本机记录。"); return; }
    const bytes = Uint8Array.from(atob(reply.media.png), c => c.charCodeAt(0));
    await load(new File([bytes], "result.png", { type: "image/png" }), id);
  }
  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    if (target.file) void load(target.file);
    if (target.messageId) void show(target.messageId);
    return () => modal.close();
  }, []);
  async function save() {
    if (!result) return;
    const reply = await request({ type: "media-export", chatId, messageId: result });
    setNotice(reply?.ok ? reply.media?.cancelled ? "已取消另存。" : "已保存到新文件。" : "请另选项目外的新 PNG 文件名。");
  }
  async function submit() {
    if (video || comparing || busy || !allowed || state.busy) return;
    const prompt=[isVision(mode)?sampleNote:"",description.trim()].filter(Boolean).join("\n");
    if(prompt.length>2000){setNotice("请缩短描述，为取帧说明留出空间。");return;}
    const png = mode === "generate" ? "" : picture?.toDataURL("image/png").split(",")[1] ?? "";
    if (png.length > MAX_PNG * 4 / 3) { setNotice("图片超过 6 MiB，请裁剪后发送。"); return; }
    setSending(true); setNotice("");
    try {
      const reply = await request({ type: "media-run", provider, chatId, mode, png, prompt });
      if (!reply?.ok) {
        const detail = reply && reply.code.startsWith("MEDIA_ACCESS_") ? " 未上传图片或描述，未占用预算。" : " 请查看用量，系统不会自动重发。";
        setNotice((reply ? errorText(reply.code) : "请求中断") + detail);
        return;
      }
      if (reply.media?.cancelled) { setNotice("已取消，图片未发送。"); return; }
      if (isVision(mode)) { close(); return; }
      if (reply.media?.messageId) {
        setMode("edit"); setDescription(""); await show(reply.media.messageId);
      }
    } finally { setSending(false); }
  }

  return <dialog className="studio" ref={dialog} aria-label="图片工作台"
    onCancel={e => { e.preventDefault(); if (!busy) close(); }}
    onPaste={e => {
      if (video || comparing) { if(e.clipboardData.files.length)e.preventDefault(); return; }
      const file = e.clipboardData.files[0];
      if (file && !busy) { e.preventDefault(); if (mode === "generate") setMode("view"); void load(file); }
    }}>
    <header><strong>图片工作台</strong><span>{profile.providerLabel}</span><button disabled={busy} aria-label="关闭图片工作台" onClick={close}><X size={17}/></button></header>
    {video ? <React.Suspense fallback={<p>正在打开本地视频…</p>}>
      <VideoStudio chatId={chatId} request={request} back={()=>setVideo(false)} adopt={(frame,note)=>{
        setVideo(false);setPicture(frame);setOriginal(frame);setResult(undefined);setNotice("");setSampleNote(note);
        if(!isVision(mode))setMode("view");
      }}/>
    </React.Suspense> : comparing && deepseek && picture && mode==="code" ?
      <ScreenshotComparison target={picture} back={()=>setComparing(false)}
        available={allowed && !state.busy && !state.historyCompactionNeedsCheck}
        adopt={text=>adoptDifference([description.trim(),text].filter(Boolean).join("\n\n"))}/> :
    <div className="studio-body">
      <section className="studio-controls">
        <div className="studio-tabs" style={deepseek ? {gridTemplateColumns:"1fr 1fr"} : undefined}>{(Object.keys(MEDIA_LABEL) as MediaMode[]).filter(key => !deepseek || isVision(key)).map(key =>
          <button key={key} disabled={busy} aria-pressed={key === mode} onClick={() => { setMode(key); setNotice(""); }}>{MEDIA_LABEL[key]}</button>)}</div>
        <button className="compare-open" disabled={busy} onClick={()=>setVideo(true)}>本地视频与取帧</button>
        {sampleNote && isVision(mode) && <small>随图发送 · {sampleNote} <button disabled={busy} onClick={()=>setSampleNote("")}>移除说明</button></small>}
        <textarea aria-label="图片描述" maxLength={2000} rows={5} disabled={busy} placeholder={hint} value={description} onChange={e => setDescription(e.target.value)}/>
        <small>{mode === "code" ? "先生成可编辑的修改要求。确认发送编程任务后才会修改隔离副本。" :
          isVision(mode) ? "仅分析当前预览图，不读取项目。" : "输出 1 张 1024 × 1024 PNG，质量为中等。"}</small>
        {deepseek && mode === "code" && <small>Flash 分析截图，本机测量预览图中的色块和间距。确认文字草稿后由 Flash 思考模式改代码，费用另计。</small>}
        {deepseek && mode === "code" && picture && <button className="compare-open" disabled={busy} onClick={()=>setComparing(true)}>本机对比当前页面截图</button>}
        {deepseek && mode === "view" && <small>询问配色或尺寸时，回答会附上本机能测量的色值和边界。</small>}
        <div className="studio-rates"><small>{mediaRates(mode,provider)}</small><strong>预留 {profile.symbol} {(mediaReserve(mode,provider) / 1e6).toFixed(6)}</strong>
          <small>计入{deepseek ? "人民币" : "美元"}账本，按用量估算。{mode === "generate" ? "不会发送旧图片。" : "请先遮挡敏感内容。"}</small></div>
        {forecast && forecast.missing>0 && <small role="status">按读图全额预留计算，后续启动编程还差 {profile.symbol}{(forecast.missing/1e6).toFixed(6)}。读图后按实际用量重新检查。</small>}
        {!allowed && <small>请先处理待审阅的改动或核对任务状态。</small>}
        {!ready && !busy && <button onClick={setup}>设置密钥、预算和今日费率</button>}
        {notice && <div role="status" className="studio-notice">{notice}</div>}
        {sending ? <button className="primary-button" onClick={() => void request({ type: "media-stop", chatId })}>停止图片请求</button> :
          <button className="primary-button" onClick={() => void submit()} disabled={!ready || !allowed || busy || state.busy || mode !== "generate" && !picture || !isVision(mode) && !description.trim()}>
            {mode === "code" ? "提取修改要求" : mode === "view" ? "分析图片" : mode === "edit" ? "生成修改版" : "生成图片"}</button>}
      </section>
      <section className="studio-preview">
        {mode === "generate" ? <div className="studio-stage"><div><ImagePlus size={30}/><p>{sending ? "正在生成…" : "生成结果将在这里显示"}</p><small>文生图只发送描述</small></div></div> :
          <ImagePreview picture={picture} original={original} change={setPicture} busy={busy} load={load} save={result ? save : undefined}/>}
        {deepseek && picture && <LocalMeasurements picture={picture}/>}
      </section>
    </div>}
  </dialog>;
}
