// Independent, fixed oracle for the synthetic dispatch board. No paths or
// measurements from the oracle's DOM are exposed to the file selection loop.
import { BrowserWindow } from "electron";
import { compare } from "./vision-benchmark.mjs";
import path from "node:path";
import { writeFileSync } from "node:fs";

const sizes=[[1280,840],[970,840],[390,844]];
export async function draw(tree,[width,height]=sizes[0]){
  const win=new BrowserWindow({show:false,width,height,useContentSize:true,
    webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,partition:"dispatch-acceptance"}});
  try {
    // Inline only the previously validated synthetic styles to avoid file URLs.
    const html=tree["index.html"].replace(/<link rel="stylesheet"( media="print")? href="([^"]+)">/g,
      (_,media,name)=>"<style"+(media??"")+">"+tree[name]+"</style>");
    await win.loadURL("data:text/html;charset=utf-8,"+encodeURIComponent(html));
    const evidence=await win.webContents.executeJavaScript('({overflow:document.documentElement.scrollWidth>innerWidth || [...document.querySelectorAll("article")].some(e=>e.scrollHeight>e.clientHeight || e.scrollWidth>e.clientWidth),boxes:[...document.querySelectorAll("header,h2,article")].map(e=>{const b=e.getBoundingClientRect();return [b.x,b.y,b.width,b.height]})})');
    const image=await win.webContents.capturePage();
    const pixels=image.toBitmap();
    if(pixels.length!==width*height*4 || evidence.boxes.length!==13)throw Error("BOARD_RENDER");
    return {image,pixels,width,height,...evidence};
  } finally {win.destroy();}
}

export async function boardOracle(fixture,dir) {
  const references=[];
  for(const size of sizes) {
    const target=await draw(fixture.target,size),before=await draw(fixture.initial,size);
    const metrics=compare(target,before);
    if(target.overflow || metrics.changedPct<=10)throw Error("BOARD_BASELINE");
    references.push(target);
    for(const [name,shot] of Object.entries({target,before}))
      writeFileSync(path.join(dir,size[0]+"-"+name+".png"),shot.image.toPNG(),{flag:"wx"});
    console.log(JSON.stringify({width:size[0],before:metrics}));
  }
  return {
    reference:references[0],
    async grade(tree,stage){
      const metrics=[];
      for (const [i,size] of sizes.entries()){
        const shot=await draw(tree,size);
        writeFileSync(path.join(dir,size[0]+"-"+stage+".png"),shot.image.toPNG(),{flag:"wx"});
        metrics.push({width:size[0],...compare(references[i],shot)});
      }
      const untouched=Object.keys(fixture.initial).every(name=>fixture.active.includes(name) || fixture.initial[name]===tree[name]);
      const pass=untouched && metrics.every(m=>!m.overflow && m.changedPct<=10 && m.meanBox<=5 && m.maxBox<=16);
      console.log(JSON.stringify({stage,metrics,untouched,pass}));
      return {metrics,pass};
    }
  };
}
