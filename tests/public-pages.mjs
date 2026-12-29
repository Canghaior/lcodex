// Test-only input. npm install --ignore-scripts --legacy-peer-deps --prefix
// <owned run> react-paginate@8.3.0 prop-types@15.8.1. No project install,
// import, build script or unreviewed model output executes on the host.
import {createHash} from "node:crypto";
import {readFileSync,realpathSync,statSync,writeFileSync} from "node:fs";
import path from "node:path";
import {BrowserWindow} from "electron";
import {build} from "vite";
import {analyzePixels} from "../dist/src/shared/measure.js";

const check=(v,k)=>{if(!v)throw Error(k);};
const logic="react_components/PaginationBoxView.js",style="theme/basic/react-paginate.css";
const files=["LICENSE","README.md","package.json","react_components/index.js","react_components/BreakView.js",
  "react_components/PageView.js",logic,"react_components/utils.js",style,"theme/basic/README.md"];
const sha="994d8e604b403c6d038433b9f35f92c246a419bf5ef1068f40f9949947750438";
function input(){
  const name=process.env.LCODEX_PUBLIC_PAGES;
  check(/^upstream pages-[a-zA-Z0-9]{6}$/.test(name),"PAGES_DIRECTORY");
  const dir=path.resolve(".local/runs",name);
  const safe=file=>{
    const full=path.join(dir,file);
    check(realpathSync.native(full)===full && statSync(full).size<100000,"PAGES_SOURCE");
    return readFileSync(full,"utf8");
  };
  check(JSON.parse(safe(".lcodex-run.json")).kind==="generated-validation-run","PAGES_OWNERSHIP");
  const lock=JSON.parse(safe("package-lock.json")).packages;
  check(lock["node_modules/react-paginate"].integrity==="sha512-TptZE37HPkT3R+7AszWA++LOTIsIHXcCSWMP9WW/abeF8sLpJzExFB/dVs7xbtqteJ5njF6kk+udTDC0AR3y5w==" &&
    lock["node_modules/prop-types"].version==="15.8.1","PAGES_LOCK");
  const h=createHash("sha256");
  const tree=Object.fromEntries(files.map(n=>{
    const data=safe("node_modules/react-paginate/"+n);
    h.update(JSON.stringify([n,data]));
    return [n,data.replaceAll("\r\n","\n")];
  }));
  check(h.digest("hex")===sha,"PAGES_SOURCE_CHANGED");
  return {dir,tree};
}

export function pagesCase(blind=false){
  const {dir,tree}=input();
  const initial={...tree},target={...tree};
  initial[logic]=tree[logic].replace("selected + 1 : undefined","selected + 2 : undefined");
  check(initial[logic]!==tree[logic],"PAGES_REGRESSION");
  target[logic]=tree[logic].replace("previousLabel: 'Previous'","previousLabel: 'Back'").replace("nextLabel: 'Next'","nextLabel: 'Forward'");
  target[style]=tree[style].replace("#0366d6","#6736bd").replace("7px","14px");
  // Test inside MXC only. The independent click oracle never loads this test.
  const regression=[
    'import test from "node:test";import assert from "node:assert/strict";import {readFileSync} from "node:fs";',
    'const code=readFileSync("'+logic+'","utf8"),css=readFileSync("'+style+'","utf8");',
    'const lines=(s,re)=>JSON.stringify(s.split(/\\r?\\n/).filter(line=>re.test(line)));',
    'test("default paging labels",()=>{assert.ok(/previousLabel: .Back./.test(code)&&/nextLabel: .Forward./.test(code),"LABELS at '+logic+' received lines="+lines(code,/^ +(?:previous|next)Label: [\\x27"]/));});',
    'test("selected color and corner radius",()=>{assert.ok(css.includes("#6736bd")&&css.includes("14px"),"THEME at '+style+' received lines="+lines(css,/background|radius/));});',
    'test("next advances one and respects the last page",()=>{',
    ' const start=code.indexOf("  handleNextPage =");const end=code.indexOf("  handlePageSelected =",start);',
    ' assert.ok(start>0&&end>start); const C=Function("return class Pager {"+code.slice(start,end)+"}")();',
    ' for(const selected of [0,1,2,3,4]){const p=new C();p.state={selected};p.props={pageCount:5};',
    ' let to=-1;p.handleClick=(e,a,n)=>{to=n};p.handleNextPage({});',
    ' const expected=selected<4?selected+1:undefined;',
    ' assert.equal(to,expected,"NEXT_OFFSET at '+logic+' handleNextPage, selected="+selected+", received="+to+", expected="+expected+", source lines="+lines(code.slice(start,end),/\\S/));}});',''
  ];
  if(blind){
    target[logic]=target[logic].replace("previousLabel: 'Back'","previousLabel: 'Earlier'").replace("nextLabel: 'Forward'","nextLabel: 'Later'");
    target[style]=target[style].replace("#6736bd","#176f85");
  }
  initial["order.test.mjs"]=target["order.test.mjs"]=regression.filter(line=>!blind ||
    !line.startsWith('test("default paging labels"') && !line.startsWith('test("selected color')).join("\n");
  if(blind)check(!/Earlier|Later|#176f85|14px/i.test(Object.values(initial).join("\n")),"PAGES_HINT_LEAK");
  return {dir,initial,target,logic,style,changed:[logic,style]};
}

async function bundle(f,tree){
  // Only use the two locally pinned source trees. Never run a candidate
  // until we have compared the entire tree byte for byte.
  const prefix="virtual:pagination/";
  const entry=prefix+"example.jsx";
  const built=await build({configFile:false,envFile:false,publicDir:false,logLevel:"silent",
    resolve:{alias:{"prop-types":path.join(f.dir,"node_modules/prop-types/index.js")}},
    plugins:[{name:"pages-fixture",enforce:"pre",
      resolveId(id,from){
        if(id.startsWith(prefix))return id;
        if(from?.startsWith(prefix) && id.startsWith(".")){
          const file=path.posix.join(path.posix.dirname(from.slice(prefix.length)),id)+".js";
          check(Object.hasOwn(tree,file),"PAGES_IMPORT");
          return prefix+file+"x";
        }
      },
      load(id){
        if(id===entry)return 'import React from "react";import {createRoot} from "react-dom/client";import Pager from "./react_components/index";'+
          'createRoot(document.getElementById("pages")).render(<Pager containerClassName="react-paginate" initialPage={1} pageCount={5} onPageChange={e=>window.historyList.push(e.selected)}/>);';
        if(id.startsWith(prefix))return tree[id.slice(prefix.length,-1)];
      }
    }],build:{write:false,minify:false,rolldownOptions:{input:entry,output:{format:"iife"}}}});
  const js=built.output.find(o=>o.type==="chunk").code;
  check(js && built.output.length===1,"PAGES_BUILD");
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'">'+
    '<style>body{margin:0;color:#293250;font:20px Arial;background:#f6f7fb}main{margin:4vw auto;max-width:1000px;background:white;padding:24px}table{width:100%;font:16px Arial}td{padding:12px;border-bottom:1px solid #d6deed}h1{font-size:28px}#pages{margin:32px auto}'+
    tree[style]+'@media(max-width:700px){ul.react-paginate{padding:0}ul.react-paginate li a{padding:4px 8px}body{font-size:15px}main{padding:10px}}</style>'+
    '<main><h1>Inventory</h1><table>'+Array.from({length:5},(_,i)=>'<tr><td>Item '+(i+6)+'</td><td>In stock</td><td>'+(50-i*7)+'</td></tr>').join("")+
    '</table><div id="pages"></div></main><script>window.historyList=[];'+js.replace(/<\/script/gi,"<\\/script")+'</script>';
}
async function inspect(html,width){
  const win=new BrowserWindow({show:false,width,height:560,useContentSize:true,
    webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,partition:"pages-benchmark",backgroundThrottling:false}});
  try{
    const wc=win.webContents;
    async function bounded(job){
      let timer;
      try{return await Promise.race([job,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("PAGES_RENDER_TIMEOUT")),8000);})]);}
      finally{clearTimeout(timer);}
    }
    const ready=new Promise(r=>win.once("ready-to-show",r));
    await bounded(Promise.all([wc.loadURL("data:text/html;charset=utf-8,"+encodeURIComponent(html)),ready]));
    const labels=await bounded(wc.executeJavaScript('(async()=>{for(let n=0;n<100&&!document.querySelector("li.next");n++)await new Promise(r=>setTimeout(r,20));return Array.from(document.querySelectorAll("li a"),a=>a.textContent)})()'));
    check(labels.length===7,"PAGES_MOUNT");
    const image=await bounded(wc.capturePage());
    check(image.getSize().width===width&&image.getSize().height===560,"PAGES_CAPTURE");
    const clicks=await bounded(wc.executeJavaScript('(async()=>{const seq=[];for(const key of ["next","previous","previous","previous","next","next","next","next","next"]){document.querySelector("li."+key+" a").click();await new Promise(r=>setTimeout(r,32));seq.push(document.querySelector("[aria-current=page]").textContent)}return {seq,callbacks:window.historyList,overflow:document.documentElement.scrollWidth>innerWidth}})()'));
    return {image,labels,...clicks};
  }finally{win.destroy();}
}
export async function pagesOracle(f,report,checkMistakes=false){
  const sizes=[1180,880,390];
  const capture=async tree=>{
    const html=await bundle(f,tree),shots=[];
    for(const width of sizes)shots.push(await inspect(html,width));
    return shots;
  };
  const wanted=await capture(f.target);
  if(checkMistakes){
    // Trusted source variants only. Reproduce two earlier radius choices
    // without loading responses, tool history or unreviewed executable text.
    const ref=wanted[0].image;
    const pixels=analyzePixels(ref.toBitmap(),sizes[0],560);
    const adjacent=pixels?.text.split("\n").filter(s=>/^\d+,\d+ \d+×25 #ffffff R≈13$/.test(s)).length;
    check(adjacent===4 && pixels.text.includes("统一按外沿 R≈14 px"),"PAGES_INNER_OUTLINE");
    // Alter the rendered words and fill without changing the starting files.
    // A replay of the first answer must not pass this control.
    const alternate={...f.target,
      [logic]:f.target[logic].replace("previousLabel: 'Earlier'","previousLabel: 'Older'")
        .replace("nextLabel: 'Later'","nextLabel: 'Newer'"),
      [style]:f.target[style].replace("#176f85","#903a71")};
    check(!/\b(?:Older|Newer)\b|#903a71/.test(Object.values(f.initial).join("\n")),"PAGES_ALT_LEAK");
    const {readControls,simulateControls}=await import("./blind-control-input.mjs");
    const other=await inspect(await bundle(f,alternate),sizes[0]);
    const extracted=readControls(other.image);
    const inferred=simulateControls({initial:f.initial,logic,style},extracted);
    check(inferred.target[logic]===alternate[logic] && inferred.target[style]===alternate[style],"PAGES_ALT_OCR");
    const diffs=[];
    for(const css of [
      f.target[style].replace("14px","999px"),
      f.target[style].replace("14px","4px").replace("background-color: #176f85;","background-color: #176f85;\n  border-radius: 14px;")
    ]){
      check(css!==f.target[style],"PAGES_NEGATIVE_CONTROL");
      const shots=await capture({...f.target,[style]:css});
      diffs.push(shots.filter((a,i)=>!a.image.toBitmap().equals(wanted[i].image.toBitmap())).length);
    }
    console.log(JSON.stringify({adjacent,diffs}));
    check(diffs[1]===sizes.length,"PAGES_WRONG_RADIUS_UNDETECTED");
  }
  for(const ref of wanted){
    check(ref.labels.join(",")===(f.target[style].includes("#176f85")?"Earlier,1,2,3,4,5,Later":"Back,1,2,3,4,5,Forward") && !ref.overflow &&
      ref.seq.join(",")==="3,2,1,1,2,3,4,5,5" && ref.callbacks.join(",")==="1,2,1,0,1,2,3,4","PAGES_REFERENCE");
  }
  const test=async(tree,stage)=>{
    check(JSON.stringify(Object.entries(tree).sort())===JSON.stringify(Object.entries(stage==="before"?f.initial:f.target).sort()),"PAGES_TREE");
    const actual=await capture(tree);
    const behavior=actual.every((a,i)=>a.seq.join()===wanted[i].seq.join()&&a.callbacks.join()===wanted[i].callbacks.join());
    const visual=actual.every((a,i)=>!a.overflow&&a.image.toBitmap().equals(wanted[i].image.toBitmap()));
    if(report)actual.forEach((shot,i)=>writeFileSync(path.join(report,stage+"-"+sizes[i]+".png"),shot.image.toPNG(),{flag:"wx"}));
    console.log(JSON.stringify({stage,visual,behavior,widths:sizes,clicks:actual[0].seq}));
    return {visual,behavior};
  };
  const before=await test(f.initial,"before");
  check(!before.visual&&!before.behavior,"PAGES_BASELINE");
  return {test,reference:wanted[0]};
}
