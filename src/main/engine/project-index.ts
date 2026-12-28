import { posix } from "node:path";
import type { CapturedFile } from "../../../validation/windows-file-guard.js";

type Alias = {prefix:string; roots:string[]};
function aliasHints(files:Map<string,CapturedFile>,scope:string) {
  const aliases:Alias[]=[];
  for(const config of ["tsconfig.json","tsconfig.app.json","jsconfig.json"]){
    const file=files.get(posix.join(scope,config));
    if(!file || file.base64.length>65536)continue;
    try {
      const options=JSON.parse(Buffer.from(file.base64,"base64").toString("utf8"))?.compilerOptions;
      const base:unknown=options?.baseUrl??".";
      if(typeof base!=="string" || base.length>120 || /[:\\\0]|^\//.test(base))continue;
      for(const [pattern,targets] of Object.entries(options?.paths??{}).slice(0,24)){
        if(!/^[\w@-][\w@/.-]{0,60}\/\*$/.test(pattern) || !Array.isArray(targets))continue;
        const roots=targets.slice(0,4).filter((v):v is string=>typeof v==="string" && /^\.?[\w@/.-]{1,120}\/\*$/.test(v) && !v.startsWith("/"))
          .map(v=>posix.join(scope,base,v.slice(0,-1)));
        if(roots.length)aliases.push({prefix:pattern.slice(0,-1),roots});
      }
    } catch { /* Config hints are optional. Never load extends or plugins. */ }
  }
  return aliases.sort((a,b)=>b.prefix.length-a.prefix.length);
}

function routeHint(file:string,request:string){
  const route=file.match(/^(?:src\/)?(?:app\/(.+)\/page|pages\/(.+?)(?:\/index)?)\.[jt]sx?$/i);
  if(!route)return 0;
  const parts=(route[1]??route[2]!).split("/").filter(s=>!s.startsWith("("));
  const fixed=parts.filter(s=>!s.startsWith("["));
  if(!fixed.length)return 0;
  if(request.includes("/"+fixed.join("/")))return 2;
  return fixed.some(s=>s.length>=3 && request.includes(s))?1:0;
}

// Only rank filenames already present in the approved snapshot. No loader,
// project configuration code, or filesystem resolution is involved.
export function sourceEntries(snapshot: readonly CapturedFile[], scope: string|undefined, prompt:string, visual=false) {
  const files = new Map(snapshot.filter(f=>f.kind==="text" && (!scope || f.relative.startsWith(scope+"/")))
    .map(f=>[f.relative,f]));
  const aliases=aliasHints(files,scope??"");
  const request=prompt.slice(0,16384).replaceAll("\\","/").toLowerCase();
  const paths=[...files.keys()];
  const relative=(name:string)=>scope?name.slice(scope.length+1):name;
  const named=paths.filter(n=>request.includes(n.toLowerCase()) || request.includes(relative(n).toLowerCase())).slice(0,8);
  const routes=paths.map(n=>({n,score:routeHint(relative(n).toLowerCase(),request)}))
    .filter(r=>r.score).sort((a,b)=>b.score-a.score).slice(0,6).map(r=>r.n);
  const roots=paths.filter(name=>/^(?:index\.html|(?:src\/)?(?:(?:index|main|app)|app\/(?:layout|page))\.m?[jt]sx?)$/i.test(relative(name)));
  const queue=[...new Set([...named,...routes,...roots])].slice(0,16);
  const seen = new Set(queue);
  const extensions=["",".ts",".tsx",".js",".jsx",".mts",".mjs","/index.ts","/index.tsx","/index.js","/index.jsx",".css",".scss"];
  let resolutions=0;
  for (let i=0;i<queue.length && i<24 && queue.length<40 && resolutions<1024;i++) {
    const file=files.get(queue[i]!)!;
    const text=Buffer.from(file.base64.slice(0,65536),"base64").toString("utf8");
    const add=(value:string,allowBare=false)=>{
      if (++resolutions>1024 || queue.length>=40 || !value || /[:\\\0]|^\/\//.test(value)) return;
      const clean=value.split(/[?#]/,1)[0]!;
      if (!clean) return;
      const alias=aliases.find(a=>clean.startsWith(a.prefix));
      if(!alias && !allowBare && !/^[./]/.test(clean))return;
      const bases=alias ? alias.roots.map(root=>posix.join(root,clean.slice(alias.prefix.length))) :
        [clean.startsWith("/") ? posix.join(scope??"",clean.slice(1)) : posix.join(posix.dirname(file.relative),clean)];
      for(const base of bases){
        // TS projects can use the emitted JS extension even in TSX sources.
        // Keep exact captured files first and never resolve a path on disk.
        const candidates=/\.jsx?$/.test(base)
          ? [base,base.replace(/\.jsx?$/,".ts"),base.replace(/\.jsx?$/,".tsx")]
          : /\.mjs$/.test(base) ? [base,base.slice(0,-4)+".mts"] : extensions.map(ext=>base+ext);
        for (const name of candidates) {
          if (!files.has(name)) continue;
          if (!seen.has(name)) { seen.add(name); queue.push(name); }
          return;
        }
      }
    };
    if (/\.html$/i.test(file.relative)) {
      for (const [tag] of text.matchAll(/<(?:link|script)\b[^>]{1,1024}>/gi)) {
        if (/\bmedia\s*=\s*["']?print\b/i.test(tag) || /^<link/i.test(tag) && !/\bstylesheet\b/i.test(tag)) continue;
        const value=tag.match(/\b(?:href|src)\s*=\s*["']([^"']+)["']/i)?.[1];
        if (value) add(value,true);
      }
    } else if (/\.(?:m?[jt]sx?|css|scss)$/i.test(file.relative)) {
      for (const match of text.matchAll(/(?:@import|\bfrom|\bimport|\brequire)\s{0,40}(?:(?:url\s{0,12})?\(\s{0,40})?["']([^"'\r\n]{1,240})["']/g)) {
        add(match[1]!,/\.s?css$/.test(file.relative));
      }
    }
  }
  const stems=new Set(queue.map(n=>posix.basename(n).split(".")[0]!.toLowerCase()));
  for(const name of paths){
    if(queue.length>=48)break;
    const test=posix.basename(name).match(/^(.+?)\.(?:test|spec)\.m?[jt]sx?$/i);
    if(test && stems.has(test[1]!.toLowerCase()) && !seen.has(name))queue.push(name);
  }
  return visual ? queue : queue.filter(n=>!n.endsWith(".html") || named.includes(n));
}
export function visualEntries(snapshot: readonly CapturedFile[], scope?:string) {
  return sourceEntries(snapshot,scope,"",true);
}

// Rank only names already admitted by the workspace capture. No filesystem
// lookup, project instructions, or permission changes are involved.
export function projectIndex(files: readonly string[], prompt: string, profiled: boolean, scope?: string, visual: readonly string[] = []) {
  const request = prompt.replaceAll("\\", "/").toLowerCase();
  const folder = scope?.toLowerCase();
  const terms = (text: string): string[] => text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  const keywords = new Set(terms(prompt));
  const entries = files.map(file => {
    const name = file.replaceAll("\\", "/").toLowerCase();
    const base = name.slice(name.lastIndexOf("/") + 1);
    const stem = base.replace(/(?:\.(?:spec|test))?\.[^.]+$/, "");
    const inScope = folder && name.startsWith(folder + "/");
    const named = request.includes(name) && name.includes("/");
    const entry = /^(?:package\.json|readme\.md|agents\.md|index\.html|main\.py)$/.test(name);
    const qualifiedElsewhere = request.includes("/" + base);
    const rank = !profiled ? 0 : named ? 100 : entry ? 75 : !qualifiedElsewhere && request.includes(base) ? 80 :
      visual.includes(file) ? 70 : qualifiedElsewhere ? 0 :
      stem.length >= 2 && request.includes(stem) ? 50 :
      terms(file.slice(name.lastIndexOf("/") + 1).split(".")[0]!).some(term => keywords.has(term)) ? 40 : 0;
    return { file, score: rank + (profiled && inScope ? 10 : 0) };
  });
  if (profiled) entries.sort((a, b) => b.score - a.score);
  const index: string[] = [];
  let bytes = 2;
  for (const { file } of entries) {
    if (index.length === 80) break;
    const extra = Buffer.byteLength(JSON.stringify(file)) + Number(index.length > 0);
    if (bytes + extra > 6144) {
      if (profiled) continue;
      break;
    }
    index.push(file);
    bytes += extra;
  }
  return index;
}
