import React, { useEffect, useRef, useState } from "react";
import { compareScreenshots, differenceDraft, type VisualDifference } from "../shared/screenshot-diff.js";
import { rasterize } from "./ImagePreview.js";

type Props = { target: HTMLCanvasElement; back: () => void; available: boolean; adopt: (text:string)=>Promise<boolean> };

export function ScreenshotComparison({target,back,available,adopt}:Props) {
  const [result,setResult]=useState<{image:HTMLCanvasElement; rows:VisualDifference[]}>();
  const [selected,setSelected]=useState(0), [current,setCurrent]=useState(false);
  const [busy,setBusy]=useState(false), [notice,setNotice]=useState("");
  const canvas=useRef<HTMLCanvasElement>(null);
  const focus=result?.rows[selected];
  useEffect(()=>{
    const out=canvas.current!, ctx=out.getContext("2d")!;
    out.width=target.width; out.height=target.height;
    ctx.drawImage(current && result ? result.image : target,0,0);
    if (!focus || !selected) return;
    const {x,y,w,h}=focus;
    ctx.fillStyle="#0c172d66";
    ctx.beginPath();ctx.rect(0,0,out.width,out.height);ctx.rect(x,y,w,h);ctx.fill("evenodd");
    ctx.lineWidth=Math.max(2,out.width/350);ctx.strokeStyle="#287aff";ctx.strokeRect(x,y,w,h);
  },[result,selected,focus,target,current]);
  async function compare(file:File) {
    setBusy(true);setNotice("");setResult(undefined);setSelected(0);setCurrent(false);
    try {
      const image=await rasterize(file);
      const pixels=(c:HTMLCanvasElement)=>c.getContext("2d")!.getImageData(0,0,c.width,c.height);
      const rows=compareScreenshots(pixels(target),pixels(image));
      setResult({image,rows});
      setCurrent(true);
    } catch(e) {setNotice(e instanceof Error?e.message:"对比失败，请重新选择图片。");}
    finally {setBusy(false);}
  }
  async function useDifference() {
    if(!result || !focus?.changed || !available || busy) return;
    setBusy(true);
    try {
      if (!await adopt(differenceDraft(result.rows,focus))) setNotice("草稿未写入，请核对任务状态和草稿长度。");
    } finally {setBusy(false);}
  }
  return <div className="studio-body comparison">
    <section className="studio-controls">
      <div className="studio-actions"><button onClick={back} disabled={busy}>返回截图</button><strong>本机对比</strong></div>
      <small>以原预览为目标。请选择同一视口、缩放和滚动位置的当前页面截图。两张图都不会从此处发送。</small>
      <div className="studio-actions"><label>{result?"更换当前截图":"选择当前截图"}
        <input type="file" aria-label="当前页面截图" accept="image/png,image/jpeg" disabled={busy} onChange={e=>{
          const file=e.target.files?.[0]; e.target.value=""; if(file) void compare(file);
        }}/>
      </label></div>
      {result && <div className="region-list" aria-label="差异像素比例">
        {result.rows.map((row,i)=><button key={row.name} disabled={busy} aria-pressed={selected===i} onClick={()=>setSelected(i)}>
          <span>{row.name}</span><strong>{row.percent}</strong></button>)}
      </div>}
      {notice && <small role="status">{notice}</small>}
      {focus && <>
        <small>差异按目标区域内任一颜色或透明度通道相差超过 16 的像素统计。文字和数据变化也会计入。</small>
        <small>{available?"把描述和所选区域的测量结果加入草稿，确认发送任务后才会调用 Pro。":"请先处理待审阅的改动或核对任务状态。"}</small>
        <button className="primary-button" disabled={busy || !available || !focus.changed} onClick={()=>void useDifference()}>把所选差异加入修改草稿</button>
      </>}
    </section>
    <section className="studio-preview">
      <div className="studio-actions"><button aria-pressed={!current} onClick={()=>setCurrent(false)}>目标截图</button>
        <button aria-pressed={current} disabled={!result} onClick={()=>setCurrent(true)}>当前截图</button>
        <small>{target.width} × {target.height}</small></div>
      <div className="studio-stage"><canvas aria-label="本机对比预览" ref={canvas}/></div>
      {focus && <div className="media-text"><strong>{focus.name} · {focus.changed} 个差异像素</strong>
        {focus.detail && <div>{focus.detail}</div>}</div>}
    </section>
  </div>;
}
