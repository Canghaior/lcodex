import { BrowserWindow, session } from "electron";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { CapturedTree } from "../../../validation/windows-file-guard.js";

export async function previewWeb(parent:BrowserWindow,tree:CapturedTree,entry:string) {
  const partition = session.fromPartition("preview-"+randomUUID(),{cache:false});
  const types: Record<string,string> = {".html":"text/html",".htm":"text/html",".js":"text/javascript",".mjs":"text/javascript",".css":"text/css"};
  const prefix="lcodex://preview/";
  partition.setPermissionCheckHandler(()=>false);
  partition.setPermissionRequestHandler((_w,_p,cb)=>cb(false));
  partition.on("will-download",e=>e.preventDefault());
  partition.webRequest.onBeforeRequest((req,cb)=>cb({cancel:!req.url.startsWith(prefix)}));
  partition.protocol.handle("lcodex",req=>{
    const url = new URL(req.url);
    if (req.method!=="GET" || !req.url.startsWith(prefix)) return new Response(null,{status:403});
    let file:string;
    try {file=decodeURIComponent(url.pathname.slice(1));}catch{return new Response(null,{status:400});}
    const source=tree.files.find(item=>item.kind==="text" && item.relative===file);
    const mime=types[path.extname(file).toLowerCase()];
    if (!source || !mime || file.split("/").some(part=>part.startsWith("."))) return new Response(null,{status:404});
    return new Response(Buffer.from(source.base64,"base64").toString("utf8"),{headers:{
      "Content-Type":mime+"; charset=utf-8","X-Content-Type-Options":"nosniff",
      "Content-Security-Policy":"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; connect-src 'none'",
    }});
  });
  const win=new BrowserWindow({parent,show:false,width:960,height:800,title:"本地预览",webPreferences:{
    session:partition, sandbox:true,nodeIntegration:false,contextIsolation:true,webSecurity:true,devTools:false,spellcheck:false,webviewTag:false,
  }});
  win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  win.webContents.on("will-navigate",event=>event.preventDefault());
  win.webContents.on("will-attach-webview",event=>event.preventDefault());
  win.on("closed",()=>{partition.protocol.unhandle("lcodex");partition.webRequest.onBeforeRequest(null);});
  try {await win.loadURL(prefix+encodeURIComponent(entry));win.show();return win;}
  catch {if(!win.isDestroyed()) win.destroy();throw Error("PREVIEW_UNAVAILABLE");}
}
