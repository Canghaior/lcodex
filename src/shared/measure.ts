// Work on opaque pixels from the exact sanitized preview only. Mark
// connected pixels once. Do not infer text, object names or CSS breakpoints.
type Box = { x:number; y:number; w:number; h:number; rgb:number; area:number; radius:number };
export const REGION_PREFIX = "分区参考（起点 y+高度×列数） ";
const hex = (rgb:number) => "#" + rgb.toString(16).padStart(6,"0");
const topLeft = (a:Box,b:Box) => a.y-b.y || a.x-b.x;

export function analyzePixels(bytes: Uint8Array | Uint8ClampedArray, width: number, height: number, format: "bgra" | "rgba" = "bgra") {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 64 || height < 64 ||
      width > 2048 || height > 2048 || bytes.length !== width*height*4) return;
  const n=width*height;
  const red=format==="bgra"?2:0, blue=2-red;
  const color=(i:number)=> bytes[i*4+3]===255 ? bytes[i*4+blue]! | bytes[i*4+1]! << 8 | bytes[i*4+red]! << 16 : -1;
  const seen=new Uint8Array(n), queue=new Uint32Array(n);
  const samples=new Map<number,number>();
  const step=Math.floor(n/65536)|1;
  for(let i=0;i<n;i+=step) {
    const c=color(i);
    if(c>=0) samples.set(c,(samples.get(c)??0)+1);
  }
  const palette=[...samples].filter(([,count])=>count*step>=n/800).sort((a,b)=>b[1]-a[1]).slice(0,8);
  if (!palette.length) return;
  const boxes: Box[]=[];
  const bands=new Map<string,{width:number; positions:number[]}>();
  for(let i=0;i<n;i++) {
    if(seen[i]) continue;
    const c=color(i);
    seen[i]=1;
    if(c<0) continue;
    let left=i%width,right=left,top=Math.floor(i/width),bottom=top;
    let end=1;
    queue[0]=i;
    for(let read=0;read<end;read++){
      const p=queue[read]!, x=p%width, y=Math.floor(p/width);
      if(x<left) left=x;
      if(x>right) right=x;
      if(y>bottom) bottom=y;
      if(x && !seen[p-1] && color(p-1)===c) {seen[p-1]=1;queue[end++]=p-1;}
      if(x+1<width && !seen[p+1] && color(p+1)===c) {seen[p+1]=1;queue[end++]=p+1;}
      if(y && !seen[p-width] && color(p-width)===c) {seen[p-width]=1;queue[end++]=p-width;}
      if(y+1<height && !seen[p+width] && color(p+width)===c) {seen[p+width]=1;queue[end++]=p+width;}
    }
    const w=right-left+1,h=bottom-top+1;
    if (w>width*.32 && h<=3) {
      const key=left+"/"+right+"/"+c;
      const band=bands.get(key)??{width:w,positions:[]};
      band.positions.push(top);
      bands.set(key,band);
    }
    if (w<28 || h<18 || end<Math.max(600,n/1000,w*h*.48)) continue;
    // Missing corner area for a rounded rectangle is (1-pi/4)*radius².
    // Reject strongly asymmetric corners and large regions with cutouts.
    const bound=Math.min(36,Math.floor(Math.min(w,h)/3));
    // Small pill buttons can have a radius up to half their height.
    // Sample only the outer edge so text inside cannot increase the cut.
    const pill=h<=72 && w>=h*1.5;
    const sample=pill?Math.ceil(h/2):bound;
    const cuts=[0,0,0,0];
    let curved=true;
    // The outside of an outlined white control can be white too. Measure
    // only the component we just flooded. Reuse the visited array in place.
    for(let p=0;p<end;p++)seen[queue[p]!]=2;
    for(let j=0;j<4;j++){
      for(let dy=0;dy<sample;dy++){
        const row=(j<2?top+dy:bottom-dy)*width;
        let dx=0;
        while(dx<sample && seen[row+(j%2?right-dx:left+dx)]!==2)dx++;
        if(pill){
          const r=h/2, edge=r-Math.sqrt(r*r-(r-dy-.5)**2);
          if(Math.abs(dx-edge)>(dy===0?4:2))curved=false;
        }
        if(dy<bound)cuts[j]=cuts[j]!+Math.min(dx,bound);
      }
    }
    for(let p=0;p<end;p++)seen[queue[p]!]=1;
    // Exact-colour matching also loses a thin antialiased arc at the boundary.
    const radius=Math.round(Math.sqrt(Math.min(...cuts)/(1-Math.PI/4))-1.5);
    boxes.push({x:left,y:top,w,h,rgb:c,area:end,
      radius:pill && curved ? sample : radius>=3 && radius<=bound && Math.max(...cuts)-Math.min(...cuts)<12 ? radius : 0});
  }
  if(!boxes.length) return;
  const selected=boxes.sort((a,b)=>b.area-a.area).slice(0,12).sort(topLeft);
  // A row of matching outlined and filled pills can share a CSS radius.
  // The 1px inner outline accounts for a two-pixel height difference.
  const pills=selected.filter(b=>b.h<=72 && b.w>=1.5*b.h && b.radius===Math.ceil(b.h/2));
  const aligned=pills.find(b=>pills.filter(a=>a.y===b.y+1 && a.h===b.h-2 && a.rgb!==b.rgb &&
    Math.abs(a.w+2-b.w)<=2 && (a.x+a.w<=b.x || b.x+b.w<=a.x)).length>=2);
  const gaps=new Map<number,number>();
  for(const a of selected) for(const b of selected){
    const gap=a.y===b.y && a.h===b.h ? b.x-a.x-a.w : a.x===b.x ? b.y-a.y-a.h : 0;
    if(gap>0 && gap<=64) gaps.set(gap,(gaps.get(gap)??0)+1);
  }
  const common=[...gaps].filter(([,count])=>count>=2).sort((a,b)=>b[1]-a[1])[0];
  // A chart can have evenly spaced guides above a table. Only compare
  // separators with the same endpoints and colour, not every line on screen.
  const lines=[...bands.values()].filter(b=>b.positions.length>=2)
    .sort((a,b)=>b.width-a.width || b.positions.length-a.positions.length)[0]?.positions??[];
  const stepY=lines.length>=3 ? lines[1]!-lines[0]! : 0;
  const period=stepY>0 && lines.every((y,i)=>!i || y-lines[i-1]! === stepY) ? stepY : 0;
  const rail=selected.find(b=>b.x===0 && b.y===0 && b.h>=height*.9 && b.w<=width*.4);
  const header=selected.find(b=>b.y===0 && b.w>=width*.55 && b.h<=height*.25);
  const start=rail?.w??0;
  const groups=new Map<number,Box[]>();
  for(const box of selected){
    if(box.x<start || box.y<(header?.h??0) || box.w<width*.1 || box.h<height*.05) continue;
    const row=groups.get(box.y)??[];
    if(!row.length || (row[0]!.h===box.h && row.at(-1)!.x+row.at(-1)!.w<=box.x)) row.push(box);
    groups.set(box.y,row);
  }
  const rows=[...groups.values()].filter(row=>row.at(-1)!.x+row.at(-1)!.w-row[0]!.x>(width-start)*.7);
  // Nested bands are not independent edit targets. Keep a bounded, ordered
  // numeric hint so the host never needs to promote image text to instructions.
  const bandsForEdit: Box[][]=[];
  for(const row of rows) {
    const prev=bandsForEdit.at(-1)?.[0];
    if(!prev || prev.y+prev.h<=row[0]!.y) bandsForEdit.push(row);
  }
  const regions=bandsForEdit.length>=2 && bandsForEdit.some(row=>row.length>1)
    ? bandsForEdit.slice(0,4).map(row=>row[0]!.y+"+"+row[0]!.h+"×"+row.length).join(" ") : "";
  const inset=rows[0] && rows[0][0]!.x-start;
  const canvas=rows[0] && inset && inset>0 ? color(rows[0][0]!.y*width+start+1) : -1;
  const colors=palette.map(([c])=>hex(c));
  const canvasColor=canvas>=0?hex(canvas):undefined;
  const panelColor=rows[0] && hex(rows[0][0]!.rgb);
  const highlight=rail && selected.find(b=>b.x>0 && b.x+b.w<rail.w && b.w>rail.w/2 && b.h<rail.h*.3);
  const accent=highlight && hex(highlight.rgb);
  const secondary=colors.filter(c=>![rail && hex(rail.rgb),panelColor,canvasColor,accent].includes(c));
  const channels=(c:string)=>c.slice(1).match(/../g)!.map(n=>parseInt(n,16));
  const vivid=secondary.find(c=>Math.max(...channels(c))-Math.min(...channels(c))>80);
  const contrast=(c:string)=>Math.abs(Math.max(...channels(c))-Math.max(...channels(panelColor!)));
  const ink=panelColor && secondary.filter(c=>c!==vivid && contrast(c)>100).sort((a,b)=>contrast(b)-contrast(a))[0];
  const suggestions=[canvasColor && "底色 "+canvasColor, panelColor && "面板 "+panelColor, accent && "侧栏强调 "+accent,
    vivid && "高饱和度 "+vivid, ink && "对比色 "+ink].filter(Boolean);
  const layout=[
    rail && "左侧通栏宽 "+rail.w,header && "顶部横栏高 "+header.h,
    inset && inset>0 && rows.length>1 && rows.every(row=>row[0]!.x===start+inset) ? "内容左距 "+inset : "",
    ...rows.filter(row=>row.length>1).map(row=> "y="+row[0]!.y+" 同高 "+row.length+" 列，宽 "+row.map(b=>b.w).join("/"))
  ].filter(Boolean).join("；");
  const text=[
    "本机测量 · 预览 "+width+"×"+height+" px，原点左上。色块边界可能只覆盖组件的一部分，按实际视口换算。",
    "常见色（按占比） "+colors.join(" "),
    rows.length>1 && suggestions.length>1 ? "配色候选 "+suggestions.join("，") : "",
    layout && "布局候选 "+layout,
    regions && REGION_PREFIX+regions,
    aligned && "y≈"+aligned.y+" 同行圆角控件的内色块可能少一圈边框。若共用样式，统一按外沿 R≈"+aligned.radius+" px，保留原共享规则。",
    "色块 x,y 宽×高 颜色（圆角为估计）",
    ...selected.map(b=>b.x+","+b.y+" "+b.w+"×"+b.h+" "+hex(b.rgb)+(b.radius?" R≈"+b.radius:"")),
    common ? "重复间距 "+common[0]+" px" : "",
    lines.length>=2 ? "长横线 y="+lines.slice(0,12).join(",")+(period?"，间隔 "+period+" px":"") : ""
  ].filter(Boolean).join("\n");
  return {text,rail,header,rows,bandsForEdit,inset,colors,canvas:canvasColor,gap:common?.[0],period,
    railColor:rail && hex(rail.rgb),panelColor,accent,vivid,ink};
}
