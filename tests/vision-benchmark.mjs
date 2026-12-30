// Independent visual acceptance for the fixed dashboard. Pixel coordinates are
// compared at the same device scale. No model HTML, scripts or stylesheets run.
import { BrowserWindow } from "electron";
import { initial, goal, sizes, page, rules } from "./vision-dashboard.mjs";
import { estimateReservation, sendBoundedModel } from "../dist/validation/deepseek-request.js";
import { screenshotDraft } from "../dist/src/shared/media.js";
import { analyzePixels } from "../dist/src/shared/measure.js";
import { randomUUID } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

export const question = "按截图还原现有仪表盘的样式，保留数据和功能。重点描述各区域布局、尺寸间距、配色、行高。核对订单表、指标和图表中的可见内容。";

// Offline ablation. This adapter knows the existing dashboard's component
// roles, not the reference CSS. It has no access to the target DOM or style.
export function measuredTheme(pixels,width,height) {
  const m=analyzePixels(pixels,width,height);
  const [tiles,charts]=m.rows;
  assert.ok(tiles.length>1 && charts.length===2 && m.rail && m.header);
  return {rail:m.rail.w,header:m.header.h,pad:m.inset,gap:m.gap,radius:tiles[0].radius,tile:tiles[0].h,
    plot:charts[0].h,side:charts[1].w,row:m.period,page:m.canvas,nav:m.railColor,accent:m.accent,
    bars:m.vivid,paper:m.panelColor,ink:m.ink};
}
export async function render(tokens,[width,height]) {
  const win=new BrowserWindow({show:false,width,height,useContentSize:true,
    webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,partition:"vision-dashboard"}});
  try {
    await win.loadURL("data:text/html;charset=utf-8,"+encodeURIComponent(page(tokens)));
    const info=await win.webContents.executeJavaScript(`({
      overflow:document.documentElement.scrollWidth>innerWidth,
      boxes:[...document.querySelectorAll("aside,header,section,tbody tr")].filter(e=>e.offsetWidth)
        .map(e=>{const {x,y,width,height}=e.getBoundingClientRect();return [x,y,width,height]})
    })`);
    const image=await win.webContents.capturePage();
    const pixels=image.toBitmap();
    assert.equal(pixels.length,width*height*4);
    return {image,pixels,...info};
  } finally { win.destroy(); }
}
export function compare(a,b) {
  assert.equal(a.pixels.length,b.pixels.length);
  let different=0,total=0;
  for(let i=0;i<a.pixels.length;i+=4){
    let max=0;
    for(let j=i;j<i+3;j++){
      const d=Math.abs(a.pixels[j]-b.pixels[j]);total+=d;max=Math.max(max,d);
    }
    if(max>16) different++;
  }
  assert.equal(a.boxes.length,b.boxes.length);
  const expected=a.boxes.flat();
  const errors=b.boxes.flat().map((n,i)=>Math.abs(n-expected[i]));
  return {changedPct:+(400*different/a.pixels.length).toFixed(2),
    meanRGB:+(total*4/(3*a.pixels.length)).toFixed(2),maxBox:Math.max(...errors),
    meanBox:+(errors.reduce((s,n)=>s+n,0)/errors.length).toFixed(2),overflow:b.overflow};
}
export async function score(tokens,reference,expected=goal) {
  rules(tokens);
  const dir=path.resolve(".local/reports","vision-"+randomUUID());
  mkdirSync(dir,{recursive:true});
  const metrics=[];
  for (const size of sizes){
    const width=size[0];
    const target=width===1280?reference:await render(expected,size);
    const before=await render(initial,size), after=await render(tokens,size);
    for(const [name,shot] of Object.entries({target,before,after})){
      writeFileSync(path.join(dir,width+"-"+name+".png"),shot.image.toPNG(),{flag:"wx"});
    }
    metrics.push({width,before:compare(target,before),after:compare(target,after)});
  }
  const pass=metrics.every(m=>!m.after.overflow && m.after.changedPct<=10 && m.after.meanBox<=5 && m.after.maxBox<=16);
  console.log(JSON.stringify({metrics,pass,report:path.basename(dir)}));
  return pass;
}
// Separate bounded Flash probe. Only send observations of this synthetic image.
// The target DOM is reserved for scoring. Never evaluate model-provided code.
export const regions = [
  ["frame", 2, {rail:"sidebar width",header:"top height",pad:"inset",gap:"gutter",nav:"sidebar color",page:"canvas"}],
  ["tiles", 6, {tile:"card height",radius:"rounding",paper:"panel color",ink:"text color"}],
  ["charts", 8, {plot:"chart height",side:"right width",bars:"bars color",accent:"highlight"}],
  ["orders", 13, {row:"row pitch"}]
];

async function regionReply({ledger,key,pricing},trial,region,labels,observed) {
  pricing.requireCurrent();
  const text="Return only JSON for CSS vars "+Object.keys(labels).join(",")+" in px (integer) or hex (#rrggbb). "+
    Object.entries(labels).map(([k,label])=>label+" "+observed[k]).join(", ")+".";
  const request={model:"deepseek-flash",stream:true,store:false,reasoning:{effort:"high"},max_output_tokens:448,
    tools:[],tool_choice:"none",input:[{role:"user",content:[{type:"input_text",text}]}]};
  const {reservation}=estimateReservation("deepseek",Buffer.byteLength(JSON.stringify(request)),request.input,request.max_output_tokens);
  ledger.checkReservation(trial,reservation);
  const result=await sendBoundedModel(ledger,trial,key,request);
  const {inputTokens,outputTokens,estimatedMicros}=result.usage;
  console.log(JSON.stringify({region,reservation,inputTokens,outputTokens,estimatedMicros,status:result.response.status}));
  if(result.terminalType!=="response.completed" || result.response.status!=="completed") throw Error("LIVE_REGION_INCOMPLETE");
  const messages=result.response.output.filter(item=>item.type==="message" && item.role==="assistant");
  assert.equal(messages.length,1);
  const json=messages[0].content.filter(p=>p.type==="output_text").map(p=>p.text).join("").trim();
  try { return JSON.parse(json.replace(/^\x60{3}(json)?\s*|\s*\x60{3}$/gi,"")); }
  catch { throw Error("LIVE_STYLE_FORMAT"); }
}

export async function regionalScore(reference,expected,live) {
  const observed=measuredTheme(reference.pixels,...sizes[0]);
  rules(observed);
  const trial="regions-"+randomUUID();
  let current=initial,completed=0;
  for(const [region,end,labels] of regions) {
    try {
      const keys=Object.keys(labels);
      const delta=live ? await regionReply(live,trial,region,labels,observed)
        : Object.fromEntries(keys.map(k=>[k,observed[k]]));
      assert.deepEqual(Object.keys(delta).sort(),keys.sort());
      const candidate={...current,...delta};
      rules(candidate);
      const shot=await render(candidate,sizes[0]);
      // Recheck ALL earlier regions too. This fixture's boxes are ordered as
      // sidebar, header, four cards, two charts, table and four body rows.
      const prefix=s=>({...s,boxes:s.boxes.slice(0,end)});
      assert.equal(shot.boxes.length,13);
      const metrics=compare(prefix(reference),prefix(shot));
      console.log(JSON.stringify({region,source:live?"flash":"offline",...metrics}));
      assert.ok(!metrics.overflow && metrics.maxBox<=16 && metrics.meanBox<=5);
      current=candidate;
      completed++;
    } catch (error) {
      if(!live) throw error;
      const code=/^[A-Z_]+$/.test(error.message)?error.message:"INVALID_REGION";
      console.log(JSON.stringify({region,completed,code}));
      break;
    }
  }
  const pass=await score(current,reference,expected);
  return completed===regions.length && pass;
}

export async function reconstruct(reply,ledger,key,measurements) {
  const draft=screenshotDraft("","截图改代码 · "+question,reply,measurements);
  const prompt=draft+"\n已具备响应式结构。请只返回下面 CSS 变量的替换值 JSON，全部键都要保留。尺寸用整数像素数字，颜色用六位 #rrggbb。"+
    "rail 左侧栏宽，header 顶栏高，pad 内容外边距，gap 卡片间距，radius 卡片圆角，tile 指标卡高，plot 图表卡高，side 右图表卡宽，row 表格行高，page 画布，nav 侧栏，accent 按钮，bars 柱子，paper 卡片，ink 标题。当前值："+JSON.stringify(initial);
  const response=await sendBoundedModel(ledger,"dashboard-"+randomUUID(),key,{
    model:"deepseek-flash",stream:true,store:false,reasoning:{effort:"high"},max_output_tokens:2304,
    instructions:"仅填变量，依据测量，简短推理，直接给 JSON。",
    tools:[],tool_choice:"none",input:[{role:"user",content:[{type:"input_text",text:prompt}]}]
  },fetch,undefined,16384,"deepseek");
  console.log(JSON.stringify({complete:response.response.status==="completed",input:response.usage.inputTokens,output:response.usage.outputTokens}));
  if(response.response.status!=="completed") throw Error("LIVE_STYLE_INCOMPLETE");
  const result=response.response.output.filter(item=>item.type==="message" && item.role==="assistant")
    .flatMap(item=>item.content).filter(p=>p.type==="output_text").map(p=>p.text).join("").trim();
  let tokens;
  try { tokens=JSON.parse(result.replace(/^\x60{3}(json)?\s*|\s*\x60{3}$/gi,"")); }
  catch {throw Error("LIVE_STYLE_FORMAT");}
  try { rules(tokens); } catch {throw Error("LIVE_STYLE_INVALID");}
  const hits=["Meridian","84,290","1,284","4.72%","65.65","54%","3048","Lumen","Berlin","1,248","3045","412"].filter(s=>reply.includes(s));
  console.log(JSON.stringify({tokens,anchors:hits.length,flashMicros:response.usage.estimatedMicros}));
  return tokens;
}
