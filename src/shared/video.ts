// A single, fixed export profile. No input container, track, filename,
// script, cue, metadata, audio or user-supplied timestamp is copied.
export const FRAME_MS = 125;
export const CLIP_LIMIT = 64;
export const CLIP_BYTES = 8 * 1024 * 1024;
export const WIDTH = 640, HEIGHT = 360;
export const MAX_SOURCE = 48 * 1024 * 1024;

export function validFrames(value: unknown): value is string[] {
  if (!Array.isArray(value) || !value.length || value.length > CLIP_LIMIT) return false;
  let total = 0;
  for (const frame of value) {
    if (typeof frame !== "string" || frame.length < 48 || frame.length > 524288 ||
        frame.length % 4 || !frame.startsWith("UklGR") || (total += frame.length) > CLIP_BYTES * 4 / 3) return false;
  }
  return true;
}

function check(ok: unknown): asserts ok { if (!ok) throw Error("VIDEO_INVALID"); }
const bytes = (...n:number[]) => Uint8Array.of(...n);
function join(...parts:Uint8Array[]) {
  const result = new Uint8Array(parts.reduce((total,p)=>total+p.length,0));
  let offset=0;
  for (const part of parts) {result.set(part,offset);offset+=part.length;}
  return result;
}
// Accept only simple lossy VP8 WebP produced by an opaque canvas.
// https://developers.google.com/speed/webp/docs/riff_container
function keyframe(raw:string) {
  check(/^[A-Za-z0-9+/]+={0,2}$/.test(raw));
  const data=atob(raw);
  check(btoa(data)===raw && data.slice(0,4)==="RIFF" && data.slice(8,12)==="WEBP");
  const buffer=Uint8Array.from(data,c=>c.charCodeAt(0));
  const view=new DataView(buffer.buffer);
  let offset=12;
  // Chromium can prefix a canvas with a VP8X header and an ICC profile.
  // Require the ICC-only flag, skip this bounded chunk and discard it.
  if(data.slice(12,16)==="VP8X"){
    check(data.length>=48 && view.getUint32(16,true)===10 && view.getUint32(20,true)===32 &&
      (view.getUint32(24,true)&0xffffff)===WIDTH-1 && (view.getUint32(27,true)&0xffffff)===HEIGHT-1 &&
      data.slice(30,34)==="ICCP");
    const length=view.getUint32(34,true);
    check(length>0&&length<=65536);
    offset=38+length+(length%2);
  }
  check(data.length>=offset+24 && data.slice(offset,offset+4)==="VP8 ");
  const size=view.getUint32(offset+4,true);
  offset+=8;
  check(view.getUint32(4,true)===buffer.length-8 && size>=16 &&
    size+offset+(size%2)===buffer.length && (!(size%2)||buffer.at(-1)===0));
  const tag=view.getUint32(offset,true)&0xffffff;
  check((tag&0x19)===0x10 && (tag>>>5)>0 && (tag>>>5)<size-10 &&
    data.slice(offset+3,offset+6)==="\x9d\x01\x2a" && view.getUint16(offset+6,true)===WIDTH && view.getUint16(offset+8,true)===HEIGHT);
  return buffer.subarray(offset,offset+size);
}

function uint(n:number) {
  const octets=[n&255];
  while((n>>>=8)>0)octets.unshift(n&255);
  return bytes(...octets);
}
// https://www.matroska.org/technical/elements.html
function element(id:number,...children:Uint8Array[]) {
  const n=children.reduce((t,p)=>t+p.length,0);
  check(n<0x0fffffff);
  const size=n<127?bytes(0x80+n):uint(0x10000000+n);
  return join(uint(id),size,...children);
}
const num=(id:number,n:number)=>element(id,uint(n));
const str=(id:number,v:string)=>element(id,new TextEncoder().encode(v));
export function buildClip(frames:string[]) {
  check(validFrames(frames));
  const header=element(0x1a45dfa3,num(0x4286,1),num(0x42f7,1),num(0x42f2,4),num(0x42f3,8),
    str(0x4282,"webm"),num(0x4287,2),num(0x4285,2));
  const duration=new Uint8Array(8);
  new DataView(duration.buffer).setFloat64(0,frames.length*FRAME_MS);
  const info=element(0x1549a966,num(0x2ad7b1,1000000),element(0x4489,duration),str(0x4d80,"lcodex"),str(0x5741,"lcodex"));
  const track=element(0x1654ae6b,element(0xae,num(0xd7,1),num(0x73c5,1),num(0x83,1),num(0x9c,0),
    str(0x86,"V_VP8"),num(0x23e383,FRAME_MS*1000000),element(0xe0,num(0xb0,WIDTH),num(0xba,HEIGHT))));
  const blocks=frames.map((frame,i)=>{
    const t=i*FRAME_MS;
    return element(0xa3,bytes(0x81,t>>>8,t&255,0x80),keyframe(frame));
  });
  const cluster=element(0x1f43b675,num(0xe7,0),...blocks);
  const result=join(header,element(0x18538067,info,track,cluster));
  check(result.length<=CLIP_BYTES);
  return result;
}
