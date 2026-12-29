import type {CapturedFile} from "../../../validation/windows-file-guard.js";
import {win32} from "node:path";

// Negative preflight only, after the ordinary command contract. No disk paths
// are resolved from patch text. Unknown syntax stays with the engine.
export function misplacedHunk(patch:string,snapshot:readonly CapturedFile[],workspace?:string) {
  const files=new Map(snapshot.filter(f=>f.kind==="text").map(f=>[f.relative,f]));
  let source:string|undefined, old:string[]=[];
  const mismatch=()=>source!==undefined && old.some(s=>s.trim()) && !source.includes("\n"+old.join("\n")+"\n");
  for(const line of patch.replaceAll("\r\n","\n").split("\n")){
    if(line.startsWith("*** ")||line.startsWith("@@")){
      if(mismatch())return true;
      old=[];
      if(line.startsWith("*** Update File: ")){
        const path=line.slice(17);
        const name=(workspace && /^[A-Za-z]:[\\/]/.test(path)?win32.relative(workspace,path):path)
          .replaceAll("\\","/").replace(/^\.\//,"");
        const file=files.get(name);
        source=file?"\n"+Buffer.from(file.base64,"base64").toString("utf8").replace(/^\uFEFF/,"").replaceAll("\r\n","\n")+"\n":undefined;
      }else if(line.startsWith("*** ")&&!line.startsWith("*** Move to: "))source=undefined;
    }else if(line.startsWith(" ")||line.startsWith("-"))old.push(line.slice(1));
    else if(line==="")old.push("");
    else if(!line.startsWith("+"))source=undefined;
  }
  return mismatch();
}
