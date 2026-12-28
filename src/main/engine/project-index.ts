import { posix } from "node:path";
import type { CapturedFile } from "../../../validation/windows-file-guard.js";

// Shallow hints from already captured sources. Never resolve against disk,
// execute a loader or send the source text in the file index.
export function visualEntries(snapshot: readonly CapturedFile[], scope?: string) {
  const files = new Map(snapshot.filter(f=>f.kind==="text" && (!scope || f.relative.startsWith(scope+"/")))
    .map(f=>[f.relative,f]));
  const queue = [...files.keys()].filter(name=>/^(?:index\.html|(?:src\/)?(?:(?:index|main|app)|app\/(?:layout|page))\.[jt]sx?)$/i
    .test(scope ? name.slice(scope.length+1) : name));
  const seen = new Set(queue);
  const extensions=["",".ts",".tsx",".js",".jsx",".mts",".mjs","/index.ts","/index.tsx","/index.js","/index.jsx",".css",".scss"];
  for (let i=0;i<queue.length && i<24 && queue.length<48;i++) {
    const file=files.get(queue[i]!)!;
    const text=Buffer.from(file.base64.slice(0,65536),"base64").toString("utf8");
    const add=(value:string)=>{
      if (queue.length>=48 || !value || /[:\\\0]|^\/\//.test(value)) return;
      const clean=value.split(/[?#]/,1)[0]!;
      if (!clean) return;
      const base=clean.startsWith("/") ? posix.join(scope??"",clean.slice(1)) : posix.join(posix.dirname(file.relative),clean);
      // TS projects can use the emitted JS extension even in TSX sources.
      // Keep exact captured files first and never resolve a path on disk.
      const candidates=/\.jsx?$/.test(base)
        ? [base,base.replace(/\.jsx?$/,".ts"),base.replace(/\.jsx?$/,".tsx")]
        : /\.mjs$/.test(base) ? [base,base.slice(0,-4)+".mts"] : extensions.map(ext=>base+ext);
      for (const name of candidates) {
        if (!files.has(name)) continue;
        if (!seen.has(name)) { seen.add(name); queue.push(name); }
        break;
      }
    };
    if (/\.html$/i.test(file.relative)) {
      for (const [tag] of text.matchAll(/<(?:link|script)\b[^>]{1,1024}>/gi)) {
        if (/\bmedia\s*=\s*["']?print\b/i.test(tag) || /^<link/i.test(tag) && !/\bstylesheet\b/i.test(tag)) continue;
        const value=tag.match(/\b(?:href|src)\s*=\s*["']([^"']+)["']/i)?.[1];
        if (value) add(value);
      }
    } else if (/\.(?:m?[jt]sx?|css|scss)$/i.test(file.relative)) {
      for (const match of text.matchAll(/(?:@import|\bfrom|\bimport|\brequire)\s{0,40}(?:(?:url\s{0,12})?\(\s{0,40})?["']([^"'\r\n]{1,240})["']/g)) {
        if (/^[./]/.test(match[1]!) || /\.s?css$/.test(file.relative)) add(match[1]!);
      }
    }
  }
  return queue.slice(0,48);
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
