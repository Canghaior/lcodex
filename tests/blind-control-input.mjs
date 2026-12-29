// This Windows-only fixture adapter gets the reference bitmap and pristine
// starting files, never the oracle text, approved diff or expected CSS.
import path from "node:path";
import {spawnSync} from "node:child_process";
import {analyzePixels} from "../dist/src/shared/measure.js";

function recognize(band){
  const system=path.join(process.env.SystemRoot,"System32");
  const ocr=spawnSync(path.join(system,"WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile","-NonInteractive","-File",path.resolve("tests/read-control-row.ps1")],
    {windowsHide:true,input:band.toPNG().toString("base64"),encoding:"utf8",timeout:15000,maxBuffer:8192});
  if(ocr.status!==0)throw Error("OCR_ENGINE_UNAVAILABLE");
  return ocr.stdout.trim().split(/\r?\n/);
}

export function readControls(image){
  const {width,height}=image.getSize();
  const measured=analyzePixels(image.toBitmap(),width,height)?.text??"";
  const row=/^y≈(\d+) .*统一按外沿 R≈(\d+) px/m.exec(measured);
  if(!row)throw Error("OCR_NO_ROW");
  const boxes=measured.split("\n").map(s=>/^(\d+),(\d+) (\d+)×(\d+) (#[0-9a-f]{6}) R≈(\d+)$/.exec(s))
    .filter(m=>m && Math.abs(Number(m[2])-Number(row[1]))<=1);
  const fill=boxes.find(m=>m[2]===row[1] && m[6]===row[2]);
  if(!fill)throw Error("OCR_NO_COLOR");
  const y=Number(row[1])-12;
  const crop=(x,w,scale)=>image.crop({x,y,width:w,height:Number(fill[4])+24})
    .resize({width:Math.min(4000,w*scale),quality:"best"});
  const word=/^[A-Za-z]{3,24}$/;
  let labels=recognize(crop(0,width,3)).filter(s=>word.test(s));
  if(labels.length!==2){
    const left=Math.min(...boxes.map(m=>Number(m[1])));
    const right=Math.max(...boxes.map(m=>Number(m[1])+Number(m[3])));
    if(left<=0 || right>=width)throw Error("OCR_BOUNDS");
    // Each isolated control in this fixture has one word. Windows OCR can
    // split the initial capital from the rest. Never run recognized text.
    labels=[[0,left],[right,width-right]].map(([x,w])=>{
      for(const scale of [5,3,2]){
        const text=recognize(crop(x,w,scale)).join("");
        if(word.test(text))return text;
      }
      throw Error("OCR_LABELS");
    });
  }
  return {labels,fill:fill[5],radius:row[2]+"px"};
}

// Simulate a two-step edit, using only the extracted values. The behavior
// correction is still a scripted tool response, not autonomous inference.
export function simulateControls({initial,logic,style},controls){
  const [prev,next]=controls.labels;
  return {initial,logic,style,target:{
    ...initial,
    [logic]:initial[logic].replace(/(previousLabel: ')[^']+'/,(_,start)=>start+prev+"'")
      .replace(/(nextLabel: ')[^']+'/,(_,start)=>start+next+"'")
      .replace("selected + 2 : undefined","selected + 1 : undefined"),
    [style]:initial[style].replace(/background-color: #[\da-f]+;/,"background-color: "+controls.fill+";")
      .replace(/border-radius: \d+px;/,"border-radius: "+controls.radius+";")
  }};
}
