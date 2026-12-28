import { analyzePixels } from "./measure.js";

type Frame = { width: number; height: number; data: Uint8ClampedArray };
type Layout = NonNullable<ReturnType<typeof analyzePixels>>;
type Row = Layout["rows"][number];
export type VisualDifference = { name: string; changed: number; percent: string; x:number; y:number; w:number; h:number; detail: string };

function changedAt(a: Uint8ClampedArray, b: Uint8ClampedArray, i: number) {
  const alpha = a[i+3]!, beta = b[i+3]!;
  if (Math.abs(alpha-beta)>16) return true;
  for (let c=i;c<i+3;c++) {
    if (Math.abs(a[c]!*alpha-b[c]!*beta) > 16*255) return true;
  }
  return false;
}

function geometry(row: Row) {
  const first=row[0]!;
  return "起点 "+first.x+","+first.y+"，列宽 "+row.map(b=>b.w).join("/")+"，高 "+first.h+
    (first.radius ? "，圆角约 "+first.radius : "")+"，底色 #"+first.rgb.toString(16).padStart(6,"0");
}

// Renderer-only operation. The current image never becomes a MediaRun.
// The same rectangle is sampled on both images, never aligned or rescaled.
export function compareScreenshots(target: Frame, current: Frame) {
  const {width,height}=target;
  if (current.width!==width || current.height!==height)
    throw Error("预览尺寸不一致。目标 "+width+"×"+height+"，当前 "+current.width+"×"+current.height+"。请使用相同视口和缩放。");
  if (!Number.isInteger(width) || !Number.isInteger(height) || Math.min(width,height)<1 ||
      Math.max(width,height)>2048 || [current,target].some(f=>f.data.length!==width*height*4))
    throw Error("无法比较这两张截图。");
  const layout=(f: Frame)=>analyzePixels(f.data,width,height,"rgba");
  const ref=layout(target), actual=layout(current);
  const regions: VisualDifference[]=[];
  const measure=(name:string,x:number,y:number,w:number,h:number,detail:string)=>{
    let changed=0;
    for (let r=y;r<y+h;r++) for(let k=x;k<x+w;k++) {
      if (changedAt(target.data,current.data,(r*width+k)*4)) changed++;
    }
    const percent=(changed*100/(w*h)).toFixed(2);
    regions.push({name,changed,percent:changed && percent==="0.00"?"<0.01%":percent+"%",
      x,y,w,h,detail});
  };
  const summary=(m:Layout|undefined)=>[
    m?.gap && "重复间距 "+m.gap, m?.period && "长横线间距 "+m.period,
    m?.canvas && "底色 "+m.canvas, m?.accent && "强调色 "+m.accent, m?.vivid && "高饱和度 "+m.vivid
  ].filter(Boolean).join("，");
  measure("整页",0,0,width,height,[summary(actual) && "当前候选 "+summary(actual),summary(ref) && "目标候选 "+summary(ref)].filter(Boolean).join("\n"));
  function add(name:string,row:Row,match?:Row) {
    const first=row[0]!, last=row.at(-1)!;
    const detail=[match && "当前候选 "+geometry(match),"目标候选 "+geometry(row)].filter(Boolean).join("\n");
    measure(name,first.x,first.y,last.x+last.w-first.x,first.h,detail);
  }
  if (ref?.rail) add("侧栏",[ref.rail],actual?.rail?[actual.rail]:undefined);
  if (ref?.header) add("顶栏",[ref.header],actual?.header?[actual.header]:undefined);
  ref?.bandsForEdit.slice(0,4).forEach((row,i)=>{
    const other=actual?.bandsForEdit[i];
    add("第 "+(i+1)+" 行 · "+row.length+" 列",row,
      actual?.bandsForEdit.length===ref.bandsForEdit.length && other?.length===row.length ? other : undefined);
  });
  return regions;
}

export const DIFFERENCE_INSTRUCTION = "根据本机截图对比，只修正所选区域的样式差异，保留功能、数据和已对齐区域。优先用一个小补丁，修改后单独验证。请说明未复查的视觉效果。";
export function differenceDraft(all: VisualDifference[], selected: VisualDifference) {
  const page=all[0]!;
  return [
    DIFFERENCE_INSTRUCTION,
    `相同预览尺寸 ${page.w}×${page.h} px。所选区域 ${selected.name}，左上角和尺寸 ${selected.x},${selected.y} ${selected.w}×${selected.h}，差异像素 ${selected.percent}。`,
    selected.detail,selected!==page && page.detail,
    "测量均为预览像素，色块对应关系为估计。结合实际组件和缩放换算，避免写死坐标及页面尺寸。"
  ].filter(Boolean).join("\n");
}
