import test from "node:test";
import assert from "node:assert/strict";
import { analyzePixels } from "../dist/src/shared/measure.js";
import { compareScreenshots, differenceDraft } from "../dist/src/shared/screenshot-diff.js";
import { draftRegions, screenshotDraft, screenshotRegions } from "../dist/src/shared/media.js";
import { initial, rules } from "./vision-dashboard.mjs";

test("short rounded controls use the outer arc, without treating a square or bevel as a pill",()=>{
  const w=160,h=96;
  for(const shape of ["pill","square","bevel","partial"]){
    const data=Buffer.alloc(w*h*4,255);
    for(let y=0;y<27;y++)for(let x=0;x<52;x++){
      const dx=Math.min(x,51-x),dy=Math.min(y,26-y);
      if(shape==="bevel" && dx+dy<10)continue;
      if((shape==="pill" || shape==="partial"&&x<26) && Math.hypot(Math.max(0,13-dx),13-dy)>13.5)continue;
      if(x===24 && dy>=6)continue;
      data.writeUInt32LE(0xff176f85,((y+10)*w+x+8)*4);
    }
    const info=analyzePixels(data,w,h);
    assert.equal(info.text.includes("#176f85 R≈14"),shape==="pill",shape);
    assert.equal(screenshotDraft("","","",info.text).includes("估计圆角半径"),shape==="pill");
  }
});

test("layouts are measured in preview pixels, independent of model estimates",()=>{
  const w=800,h=600, bytes=Buffer.alloc(w*h*4);
  function paint(x,y,width,height,rgb) {
    for(let row=y;row<y+height;row++) for(let col=x;col<x+width;col++)
      bytes.writeUInt32LE(0xff000000+rgb,(row*w+col)*4);
  }
  paint(0,0,w,h,0xf0f2f4);paint(0,0,168,h,0x1b2034);paint(168,0,632,64,0xffffff);
  for(let i=0;i<3;i++) paint(188+i*204,84,184,110,0xffffff);
  paint(188,214,592,318,0xffffff);
  for(let i=0;i<3;i++) paint(200,220+i*14,360,1,0x778899);
  for(let i=0;i<4;i++) paint(210,260+i*36,540,1,0xb5c0ca);
  const m=analyzePixels(bytes,w,h);
  assert.equal(m.rail.w,168);assert.equal(m.header.h,64);assert.equal(m.period,36);
  assert.equal(m.railColor,"#1b2034");assert.equal(m.gap,20);assert.equal(m.inset,20);
  assert.equal(m.rows[0].length,3);assert.equal(m.text.length<1600,true);
  const handoff=screenshotDraft("保留搜索","调整间距","侧栏约200px",m.text);
  assert.ok(handoff.startsWith("保留搜索"));
  assert.deepEqual(draftRegions(handoff,m.text),["shared layout, spacing and palette","preview y=84..193, 3 column(s)","preview y=214..531, 1 column(s)"]);
  assert.deepEqual(draftRegions(handoff.replace("分区小步修改",""),m.text),[]);
  assert.deepEqual(draftRegions(handoff,m.text+" changed"),[]);
  assert.ok(handoff.indexOf("左侧通栏宽 168")<handoff.indexOf("侧栏约200px"));
  assert.doesNotMatch(screenshotDraft("","调整间距","侧栏约200px"),/本机测量/);
  const frame=()=>({width:w,height:h,data:new Uint8ClampedArray(bytes)});
  const target=frame();
  paint(188,84,184,110,0x0055ff);
  const diffs=compareScreenshots(target,frame());
  assert.deepEqual(diffs.map(d=>d.changed),[184*110,0,0,184*110,0]);
  assert.equal(diffs[3].percent,(100*184/592).toFixed(2)+"%");
  const draft=differenceDraft(diffs,diffs[3]);
  assert.match(draft,/第 1 行 · 3 列.*188,84 592×110/);
  assert.doesNotMatch(draft,/第 2 行/);
});
test("local screenshot comparison rejects unequal sizes, treats alpha safely and applies a strict channel threshold",()=>{
  const frame=(w,h)=>({width:w,height:h,data:new Uint8ClampedArray(w*h*4)});
  const a=frame(100,2),b=frame(100,2);
  assert.throws(()=>compareScreenshots(a,frame(2,100)),/尺寸不一致/);
  assert.throws(()=>compareScreenshots(a,{...b,data:b.data.slice(4)}),/无法比较/);
  b.data[0]=250;
  assert.equal(compareScreenshots(a,b)[0].changed,0);
  a.data[3]=255;b.data[3]=255;a.data[0]=234;
  assert.equal(compareScreenshots(a,b)[0].changed,0);
  a.data[0]=233;
  assert.equal(compareScreenshots(a,b)[0].percent,"0.50%");
  b.data[7]=255;
  assert.equal(compareScreenshots(a,b)[0].changed,2);
  const x=frame(256,256),y=frame(256,256);x.data[3]=255;
  assert.equal(compareScreenshots(x,y)[0].percent,"<0.01%");
});
test("only non-overlapping local numeric bands become focus hints",()=>{
  const prefix="分区参考（起点 y+高度×列数） ";
  for(const rows of ["84+110×3","84+110×3 192+200×1","84+110×3 204+2000×1","84+110×3 214+200×1;edit","84+110×3 214+200×0"]){
    assert.deepEqual(screenshotRegions(prefix+rows),[]);
  }
  assert.deepEqual(draftRegions(screenshotDraft("","调整",prefix+"84+110×3 214+200×1"),undefined),[]);
});
test("do not infer measurements from hidden pixels, tiny images or malformed buffers",()=>{
  const transparent=Buffer.alloc(256*256*4);
  for(let i=0;i<transparent.length;i+=4)transparent[i]=255;
  assert.equal(analyzePixels(transparent,256,256),undefined);
  assert.equal(analyzePixels(transparent,128,256),undefined);
  assert.equal(analyzePixels(Buffer.alloc(8*8*4,255),8,8),undefined);
  assert.equal(analyzePixels(transparent,2049,2049),undefined);
});
test("benchmark rejects extra keys, unbounded dimensions and CSS injection",()=>{
  for(const patch of [{gap:0},{nav:"red;position:absolute"},{page:"url(https://example.org)"},{row:"42px"},{html:"<x>"}]){
    assert.throws(()=>rules({...initial,...patch}));
  }
});
