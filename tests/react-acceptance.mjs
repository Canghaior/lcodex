// Independent build, responsive screenshot and click tests. Inputs are
// generated source plus validated literal replacements, never arbitrary JS.
import { BrowserWindow } from "electron";
import { build } from "vite";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { compare } from "./vision-benchmark.mjs";

const sizes=[[1280,880],[970,880],[390,1440]];
const check=(condition,code)=>{if(!condition)throw Error(code);};
const prefix="virtual:orbit/";
async function bundle(tree) {
  const input=tree["index.html"].match(/src="\/([^"]+)"/)[1];
  const built=await build({configFile:false,envFile:false,publicDir:false,logLevel:"silent",
    plugins:[{name:"fixture-only",enforce:"pre",
      resolveId(id,from){
        if(id.startsWith(prefix))return id;
        if(!from?.startsWith(prefix))return;
        const alias=id.startsWith("@app/") && tree["tsconfig.json"]===JSON.stringify({compilerOptions:{paths:{"@app/*":["./src/*"]}}});
        if(!alias&&!id.startsWith("."))return;
        const file=alias?"src/"+id.slice(5):path.posix.join(path.posix.dirname(from.slice(prefix.length)),id);
        const resolved=[file,file.replace(/\.js$/,".tsx"),file.replace(/\.js$/,".ts")].find(n=>Object.hasOwn(tree,n));
        check(resolved,"REACT_IMPORT");
        return prefix+resolved;
      },
      load(id){if(id.startsWith(prefix))return tree[id.slice(prefix.length)];}
    }],
    build:{write:false,minify:false,cssMinify:false,cssCodeSplit:false,rolldownOptions:{input:prefix+input,output:{format:"iife"}}}});
  const output=built.output;
  const js=output.find(f=>f.type==="chunk").code;
  const css=output.find(f=>f.fileName.endsWith(".css")).source;
  check(js && css && output.length===2,"REACT_BUNDLE");
  return tree["index.html"].replace("</head>","<style>"+css+"</style></head>")
    .replace(/<script [^>]+><\/script>/,()=>"<script>"+js.replace(/<\/script/gi,"<\\/script")+"</script>");
}

async function inspect(html,[width,height]) {
  const win=new BrowserWindow({show:false,width,height,useContentSize:true,
    webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,partition:"orbit-tests",backgroundThrottling:false}});
  const wc=win.webContents;
  try {
    const ready=new Promise(r=>win.once("ready-to-show",r));
    await win.loadURL("data:text/html;charset=utf-8,"+encodeURIComponent(html));
    await ready;
    const evidence=await wc.executeJavaScript(`(async()=>{
      const frame=()=>new Promise(r=>requestAnimationFrame(r));
      for(let i=0;i<90&&!document.querySelector("tr");i++)await frame();
      await frame(); await frame();
      const nodes=[...document.querySelectorAll("aside,h1,article,tr,button")];
      const boxes=nodes.map(n=>{const b=n.getBoundingClientRect();return [b.x,b.y,b.width,b.height]});
      const overflow=document.documentElement.scrollWidth>innerWidth || nodes.some(n=>n.scrollWidth>n.clientWidth+1);
      return {boxes,overflow,title:document.querySelector("h1")?.textContent};
    })()`);
    check(evidence.boxes.length===17,"REACT_MOUNT");
    const image=await wc.capturePage(),pixels=image.toBitmap();
    check(pixels.length===width*height*4,"REACT_CAPTURE");
    const clicks=await wc.executeJavaScript(`(async()=>{
      const frame=()=>new Promise(r=>requestAnimationFrame(r));
      const rows=()=>[...document.querySelectorAll("tr")].map(n=>[n.cells[0].textContent,n.cells[2].textContent]);
      const [reset,button]=document.querySelectorAll("button");
      const label=button.textContent, all=rows();
      button.click(); await frame();await frame();const filtered=rows();
      reset.click(); await frame();await frame();
      return {label,all,filtered,reset:rows()};
    })()`);
    const {all,label,filtered,reset}=clicks;
    const expected=all.filter(([,s])=>s===label);
    check(all.length===6 && JSON.stringify(all)===JSON.stringify(reset),"REACT_RESET");
    const filterOK=expected.length>0 && JSON.stringify(filtered)===JSON.stringify(expected);
    return {image,pixels,width,height,...evidence,label,filterOK,actual:filtered[0]?.[1]};
  } finally {win.destroy();}
}

export async function reactOracle(fixture,report) {
  const save=(stage,shot)=>writeFileSync(path.join(report,shot.width+"-"+stage+".png"),shot.image.toPNG(),{flag:"wx"});
  const target=await bundle(fixture.target),refs=[];
  for(const size of sizes){
    const ref=await inspect(target,size);
    check(ref.filterOK && !ref.overflow && ref.label==="Pending" && ref.title==="Operations","REACT_REFERENCE");
    refs.push(ref);save("target",ref);
  }
  async function test(tree,stage){
    const html=await bundle(tree),metrics=[];
    for(const [i,size] of sizes.entries()){
      const shot=await inspect(html,size);
      save(stage,shot);
      metrics.push({width:size[0],...compare(refs[i],shot),identical:refs[i].pixels.equals(shot.pixels),
        filterOK:shot.filterOK,label:shot.label,actual:shot.actual});
    }
    const visual=metrics.every(m=>m.identical && !m.overflow && m.maxBox===0);
    const behavior=metrics.every(m=>m.filterOK);
    console.log(JSON.stringify({stage,metrics,visual,behavior}));
    if(stage==="after")writeFileSync(path.join(report,"preview.html"),html,{flag:"wx"});
    return {visual,behavior,metrics};
  }
  const before=await test(fixture.initial,"before");
  check(before.behavior && !before.visual && before.metrics[0].changedPct>10,"REACT_BASELINE");
  return {reference:refs[0],test};
}
