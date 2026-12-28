import React, { useEffect, useRef, useState } from "react";
import { ImagePlus } from "lucide-react";

export async function rasterize(file: File) {
  if (file.size > 12 * 1024 * 1024) throw Error("文件超过 12 MiB，请先缩小图片。");
  const head = new DataView(await file.slice(0, 32).arrayBuffer());
  if (head.byteLength < 24 || !(head.getUint32(0) === 0x89504e47 && head.getUint32(4) === 0x0d0a1a0a ||
    head.getUint16(0) === 0xffd8 && head.getUint8(2) === 0xff)) throw Error("仅支持 PNG 和 JPEG 图片。");
  const image = new Image();
  const url = URL.createObjectURL(file);
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(Error("无法解码图片，请改用静态 PNG 或 JPEG。"));
      image.src = url;
    });
    const w = image.naturalWidth, h = image.naturalHeight;
    if (!w || !h || w * h > 24_000_000 || Math.max(w, h) > 16000) throw Error("原图尺寸过大，请先裁剪截图。");
    const scale = Math.min(1, 2048 / Math.max(w, h));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * scale)); canvas.height = Math.max(1, Math.round(h * scale));
    canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally { URL.revokeObjectURL(url); }
}

type Point = { x: number; y: number };
type Props = { picture: HTMLCanvasElement | undefined; busy: boolean; original: HTMLCanvasElement | undefined;
  change: (canvas: HTMLCanvasElement) => void; load: (file: File) => void; save: (() => void) | undefined };
export function ImagePreview({ picture, busy, original, change, load, save }: Props) {
  const preview = useRef<HTMLCanvasElement>(null), start = useRef<Point | null>(null);
  const [mask, setMask] = useState(false), [box, setBox] = useState<React.CSSProperties>();
  useEffect(() => {
    start.current = null; setBox(undefined);
    if (picture && preview.current) {
      preview.current.width = picture.width; preview.current.height = picture.height;
      preview.current.getContext("2d")!.drawImage(picture, 0, 0);
    }
  }, [picture]);
  function point(e: React.PointerEvent<HTMLCanvasElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) };
  }
  function draw(e: React.PointerEvent<HTMLCanvasElement>, finish = false) {
    if (!start.current || !picture || busy) return;
    const a = start.current, b = point(e), left = Math.min(a.x, b.x), top = Math.min(a.y, b.y);
    const width = Math.abs(a.x - b.x), height = Math.abs(a.y - b.y);
    if (!finish) {
      setBox({ left: left * 100 + "%", top: top * 100 + "%", width: width * 100 + "%", height: height * 100 + "%" });
      return;
    }
    start.current = null; setBox(undefined);
    const x = Math.floor(left * picture.width), y = Math.floor(top * picture.height);
    const w = Math.ceil((left + width) * picture.width) - x, h = Math.ceil((top + height) * picture.height) - y;
    if (w < 3 || h < 3) return;
    const next = document.createElement("canvas");
    next.width = mask ? picture.width : w; next.height = mask ? picture.height : h;
    const ctx = next.getContext("2d")!;
    ctx.drawImage(picture, mask ? 0 : -x, mask ? 0 : -y);
    if (mask) { ctx.fillStyle = "#13161a"; ctx.fillRect(x, y, w, h); }
    change(next);
  }
  return <>
    <div className="studio-actions">
      <label><ImagePlus size={15}/> {picture ? "更换图片" : "选择图片"}<input type="file" accept="image/png,image/jpeg" aria-label="选择图片文件" disabled={busy} onChange={e => {
        const file = e.target.files?.[0]; e.target.value = ""; if (file) load(file);
      }}/></label>
      {picture && <><button disabled={busy} aria-pressed={!mask} onClick={() => setMask(false)}>裁剪</button>
        <button disabled={busy} aria-pressed={mask} onClick={() => setMask(true)}>遮挡</button>
        <button disabled={busy || picture === original} onClick={() => original && change(original)}>还原</button></>}
    </div>
    <div className="studio-stage">
      {picture ? <div className="studio-frame">
        <canvas aria-label="待发送图片" ref={preview} onPointerDown={e => {
          if (!busy && e.button === 0) { start.current = point(e); e.currentTarget.setPointerCapture(e.pointerId); }
        }} onPointerMove={e => draw(e)} onPointerUp={e => draw(e, true)} onPointerCancel={() => { start.current = null; setBox(undefined); }}/>
        {box && <i style={box}/>}
      </div> : <div><ImagePlus size={30}/><p>选择文件或粘贴截图</p><small>PNG / JPEG · 最长边缩至 2048 px</small></div>}
    </div>
    <div className="studio-actions">
      <small>{picture && picture.width + " × " + picture.height + " · 在图上拖动以" + (mask ? "遮挡" : "裁剪")}</small>
      {save && <button disabled={busy || picture !== original} onClick={save}>原图另存为</button>}
    </div>
  </>;
}
