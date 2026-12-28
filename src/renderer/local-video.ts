import { buildClip, FRAME_MS, CLIP_BYTES, CLIP_LIMIT, HEIGHT, WIDTH, MAX_SOURCE } from "../shared/video.js";
import { rasterize } from "./ImagePreview.js";

export type Source = {duration:number; video?:HTMLVideoElement; slides?:HTMLCanvasElement[]; close:()=>void};
export const release = (media:HTMLVideoElement) => {
  const url=media.src;
  media.pause();
  media.removeAttribute("src");
  media.load();
  URL.revokeObjectURL(url);
};
function waitFor(media:HTMLVideoElement,event:string,signal:AbortSignal,start:()=>void) {
  return new Promise<void>((resolve,reject)=>{
    signal.throwIfAborted();
    const listeners=new AbortController();
    const finish=(ok:boolean)=>{
      listeners.abort();
      clearTimeout(timeout);
      if(ok)resolve();else reject(Error("无法解码或定位画面，请检查视频编码和时长。"));
    };
    const opts={signal:listeners.signal,once:true};
    const timeout=setTimeout(()=>finish(false),6000);
    media.addEventListener(event,()=>finish(true),opts);
    media.addEventListener("error",()=>finish(false),opts);
    signal.addEventListener("abort",()=>finish(false),opts);
    try { start(); } catch {finish(false);}
  });
}

async function seek(media:HTMLVideoElement,time:number,signal:AbortSignal){
  signal.throwIfAborted();
  if(media.seeking || Math.abs(media.currentTime-time)>0.0001 || media.readyState<2)
    await waitFor(media,"seeked",signal,()=>{media.currentTime=time;});
  signal.throwIfAborted();
  if(media.readyState<2 || media.error || Math.abs(media.currentTime-time)>0.05)throw Error("视频时间定位失败。");
}

async function decode(file:Blob,signal:AbortSignal){
  const video=document.createElement("video");
  video.muted=true;video.preload="auto";video.disableRemotePlayback=true;video.disablePictureInPicture=true;
  try {
    await waitFor(video,"loadedmetadata",signal,()=>{video.src=URL.createObjectURL(file);});
    if(!video.videoWidth || !video.videoHeight || Math.max(video.videoWidth,video.videoHeight)>3840 ||
       video.videoWidth*video.videoHeight>8294400)throw Error("请选择分辨率不超过 3840 × 2160 的视频。");
    if(!Number.isFinite(video.duration) || video.duration<=0 || video.duration>120)
      throw Error("请选择带有明确时长、最长 120 秒的视频。");
    await seek(video,0,signal);
    return video;
  } catch(error){ release(video);throw error; }
}

export async function openLocal(files:File[],signal:AbortSignal):Promise<Source>{
  const first=files[0];
  if(!first || files.length>6 || files.reduce((n,f)=>n+f.size,0)>MAX_SOURCE)
    throw Error("请选择一个视频或最多六张图片，合计不超过 48 MiB。");
  const head=new DataView(await first.slice(0,16).arrayBuffer());
  signal.throwIfAborted();
  if(head.byteLength<12)throw Error("文件不完整。");
  const webm=head.getUint32(0)===0x1a45dfa3,mp4=head.getUint32(4)===0x66747970;
  if(webm || mp4){
    if(files.length!==1)throw Error("一次只能处理一个视频。");
    const video=await decode(first.slice(0,first.size,webm?"video/webm":"video/mp4"),signal);
    return {video,duration:video.duration,close:()=>release(video)};
  }
  const slides:HTMLCanvasElement[]=[];
  for(const file of files){
    slides.push(await rasterize(file));
    signal.throwIfAborted();
  }
  return {slides,duration:slides.length,close:()=>{for(const slide of slides)slide.width=0;}};
}
export function canvas(w:number,h:number) {
  const image=document.createElement("canvas");
  image.width=w;image.height=h;
  return image;
}
async function sample(source:Source,time:number,signal:AbortSignal){
  signal.throwIfAborted();
  if(!Number.isFinite(time)||time<0||time>=source.duration)throw Error("请选择片段内的时间。");
  if(source.video){
    await seek(source.video,time,signal);
    return {image:source.video,w:source.video.videoWidth,h:source.video.videoHeight};
  }
  const slide=source.slides![Math.floor(time)]!;
  return {image:slide,w:slide.width,h:slide.height};
}
function fit(ctx:CanvasRenderingContext2D,frame:Awaited<ReturnType<typeof sample>>,x:number,y:number,w:number,h:number){
  ctx.fillStyle="#15191f";ctx.fillRect(x,y,w,h);
  const ratio=Math.min(w/frame.w,h/frame.h), fw=Math.round(frame.w*ratio),fh=Math.round(frame.h*ratio);
  ctx.drawImage(frame.image,x+Math.floor((w-fw)/2),y+Math.floor((h-fh)/2),fw,fh);
}
export async function single(source:Source,time:number,signal:AbortSignal){
  const frame=await sample(source,time,signal);
  const scale=Math.min(1,2048/Math.max(frame.w,frame.h));
  const c=canvas(Math.max(1,Math.round(frame.w*scale)),Math.max(1,Math.round(frame.h*scale)));
  fit(c.getContext("2d")!,frame,0,0,c.width,c.height);
  return c;
}

export async function grid(source:Source,start:number,end:number,signal:AbortSignal){
  const sheet=canvas(1280,792),ctx=sheet.getContext("2d")!;
  for(let n=0;n<4;n++){
    const time=start+(end-start)*n/4;
    const frame=await sample(source,time,signal);
    const x=n%2*WIDTH,y=Math.floor(n/2)*396;
    fit(ctx,frame,x,y,WIDTH,HEIGHT);
    ctx.fillStyle="#191e25";ctx.fillRect(x,y+HEIGHT,WIDTH,36);
    ctx.fillStyle="#ffffff";ctx.font="18px monospace";ctx.fillText(time.toFixed(3)+" s",x+14,y+HEIGHT+24);
  }
  return sheet;
}

export async function render(source:Source,start:number,end:number,caption:string,signal:AbortSignal,progress:(n:number)=>void){
  const count=Math.floor((end-start)*1000/FRAME_MS+1e-6);
  if(count<1 || count>CLIP_LIMIT || end-start>8 || end>source.duration || start<0)
    throw Error("短片时长须在 0.125 秒到 8 秒之间。");
  const c=canvas(WIDTH,HEIGHT),ctx=c.getContext("2d",{alpha:false})!;
  const frames:string[]=[];
  let total=0;
  for(let i=0;i<count;i++){
    const frame=await sample(source,start+i*FRAME_MS/1000,signal);
    fit(ctx,frame,0,0,WIDTH,HEIGHT);
    if(caption){
      ctx.fillStyle="rgba(0,0,0,.75)";ctx.fillRect(0,HEIGHT-48,WIDTH,48);
      ctx.font="20px sans-serif";ctx.textAlign="center";ctx.fillStyle="white";
      ctx.fillText(caption,WIDTH/2,HEIGHT-17,WIDTH-28);
    }
    const encoded=c.toDataURL("image/webp",0.80);
    if(!encoded.startsWith("data:image/webp;base64,"))throw Error("当前环境不支持 WebP 编码。");
    frames.push(encoded.slice(encoded.indexOf(",")+1));
    total+=frames[i]!.length;
    if(total>CLIP_BYTES*4/3)throw Error("短片超过 8 MiB，请缩短范围。");
    progress((i+1)*FRAME_MS);
    await new Promise(resolve=>setTimeout(resolve,0));
  }
  signal.throwIfAborted();
  const output=await decode(new Blob([buildClip(frames)],{type:"video/webm"}),signal);
  try{
    if(output.videoWidth!==WIDTH||output.videoHeight!==HEIGHT||Math.abs(output.duration-count*FRAME_MS/1000)>0.001)
      throw Error("短片时长或尺寸检查失败。");
    for(let n=0;n<count;n++)await seek(output,(n+0.5)*FRAME_MS/1000,signal);
    await seek(output,0,signal);
    return {frames,output};
  }catch(error){release(output);throw error;}
}
