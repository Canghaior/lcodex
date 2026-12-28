import path from "node:path";
import { readPrivate, writePrivate } from "../dist/validation/private-files.js";

const check=(ok,code)=>{if(!ok)throw Error(code);};
export function selectedCheckpoint(state,trial,used){
  const saved=JSON.parse(readPrivate(state,trial+".json",2048));
  check(saved?.trial===trial && used>0 && saved.used===used && saved.phase==="selected","REACT_CHECKPOINT_STALE");
  return saved;
}
export function consumeSelection(state,trial,used,sourceHash,pngHash){
  const saved=selectedCheckpoint(state,trial,used);
  check(saved.sourceHash===sourceHash && saved.pngHash===pngHash,"REACT_CHANGED");
  writePrivate(state,trial+".json",JSON.stringify({trial,phase:"editing"}));
}
export const vision="Read the large main h1 and the right filter button next to All above the table. Reply only with these two words separated by a space.";
export function readPrompt(index,main,goal){
  return ["React screenshot: "+goal+". Which files define h1, filter button and sidebar CSS?",
    "Reply only with their space-separated paths.",
    "src/main.tsx imports "+[...main.matchAll(/"\.\/([^"]+)"/g)].map(m=>m[1]).join(" "),
    index.filter(f=>/\.(tsx?|css)$/.test(f)).join(" ")].join("\n");
}

function resolve(name,names) {
  const hits=names.filter(n=>n===name || path.posix.basename(n)===name);
  check(hits.length===1 && !name.includes(".."),"REACT_NOT_CAPTURED");
  return hits[0];
}
export function selectFiles(answer,index){
  const names=answer.trim().split(/[\s,]+/).map(n=>resolve(n,index));
  check(names.length>=1 && names.length<=5 && new Set(names).size===names.length &&
    names.every(n=>/\.(tsx?|css)$/.test(n)),"REACT_READ");
  return names;
}
// Bind the two recognized labels to the selected TSX only. The filter
// implementation is not touched until a real click test produces a failure.
export function inspectControls(names,tree){
  const one=(ext,pattern)=>{
    const hits=names.filter(n=>n.endsWith(ext)).flatMap(n=>[...tree[n].split("@media")[0].matchAll(pattern)]);
    check(hits.length===1,"REACT_SOURCE_SHAPE");
    return hits[0][1];
  };
  return {
    heading:one(".tsx",/<h1>([A-Za-z]+)<\/h1>/g),
    button:one(".tsx",/<button.*?set\(true\)\}>([A-Za-z]+)<\/button>/g),
    width:one(".css",/aside\{[^}]*?\bwidth:(\d+px)/g),
    color:one(".css",/aside\{[^}]*?background:(#[a-f0-9]{6})/gi)
  };
}

export function repairPrompt(metric,source,measure,logic){
  const field=logic.match(/(row\[\d+\])===/)?.[1];
  check(field,"REACT_FIELD");
  return "FAIL got->want "+field+" "+metric.actual+"->"+metric.label+", rail "+source.width+" "+source.color+
    "->"+measure.rail.w+"px "+measure.railColor+". JSON fixes {status,width,bg}";
}

export function repairEdits(answer,source,logic){
  // Only accept three distinct scalar fields. Never evaluate model code.
  const pair=/"(width|status|bg)"\s*:\s*(?:"[#a-zA-Z0-9]+"|\d{2,3})/g;
  check(/^\{\s*P\s*,\s*P\s*,\s*P\s*\}$/.test(answer.trim().replace(pair,"P")) &&
    new Set([...answer.matchAll(pair)].map(m=>m[1])).size===3,"REACT_VALUES");
  const {status,width,bg}=JSON.parse(answer);
  const old=logic.match(/==="([A-Za-z]+)"/)?.[1];
  check(old && typeof status==="string" && /^[A-Za-z]{1,24}$/.test(status) &&
    /^[1-9]\d{1,2}(?:px)?$/.test(String(width)) && /^#?[a-f0-9]{6}$/i.test(bg),"REACT_STATUS");
  return [[old,status],[source.width,parseInt(width,10)+"px"],[source.color,bg.startsWith("#")?bg:"#"+bg]];
}

// No model-supplied shell, JS expressions, paths outside the read set or test
// modifications. Tokens can only replace whole UI labels, CSS or status literals.
export function patchLiterals(pairs,tree,opened) {
  check(pairs.length>0 && pairs.length<=8,"REACT_EMPTY");
  const next={...tree},seen=new Set();
  for(const [old,value] of pairs) {
    check(old && value && old!==value,"REACT_FORMAT");
    const matches=opened.filter(n=>Object.hasOwn(tree,n) && tree[n].includes(old));
    check(matches.length===1,"REACT_AMBIGUOUS");
    const [name]=matches;
    check(!seen.has(name+" "+old),"REACT_DUPLICATE");
    seen.add(name+" "+old);
    const word=/^[A-Za-z]{1,24}$/,px=/^[1-9]\d{1,2}px$/,color=/^#[a-fA-F\d]{6}$/;
    const css=name.endsWith(".css");
    check(css ? [px,color].some(r=>r.test(old)&&r.test(value)) : word.test(old)&&word.test(value),"REACT_TOKEN");
    const pattern=css ? "(?<=:)"+old+"(?=[;}])" : name.endsWith(".tsx") ?
      "(?<=>)"+old+"(?=</(?:h1|button)>)" : '(?<====")'+old+'(?=";)';
    const updated=next[name].replace(new RegExp(pattern,"g"),color.test(value)?value.toLowerCase():value);
    check(updated!==next[name],"REACT_MATCH");
    next[name]=updated;
  }
  return next;
}
