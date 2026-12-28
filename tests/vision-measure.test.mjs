import test from "node:test";
import assert from "node:assert/strict";
import { analyzePixels } from "../dist/src/shared/measure.js";
import { screenshotDraft } from "../dist/src/shared/media.js";
import { initial, rules } from "./vision-dashboard.mjs";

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
  assert.ok(handoff.indexOf("左侧通栏宽 168")<handoff.indexOf("侧栏约200px"));
  assert.doesNotMatch(screenshotDraft("","调整间距","侧栏约200px"),/本机测量/);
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
