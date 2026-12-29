import { randomUUID } from "node:crypto";
import { mkdirSync,writeFileSync } from "node:fs";
import { privatePath } from "../dist/validation/private-files.js";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { prepareReviewWorkspace } from "../dist/validation/review-workspace.js";
import { contentHash } from "../dist/validation/windows-file-guard.js";
import { visualEntries,projectIndex } from "../dist/src/main/engine/project-index.js";
import { analyzePixels } from "../dist/src/shared/measure.js";
import { compactPro,dashboardClient,envelope,forecast } from "./dashboard-meter.mjs";
import { createConsole } from "./react-fixture.mjs";
import { reactOracle } from "./react-acceptance.mjs";
import { writeTree } from "./dispatch-fixture.mjs";
import { vision,readPrompt,inspectControls,repairPrompt,selectFiles,patchLiterals,repairEdits,
  selectedCheckpoint,consumeSelection } from "./react-tools.mjs";

const check=(ok,code)=>{if(!ok)throw Error(code);};
const log=o=>console.log(JSON.stringify(o));
const decode=files=>Object.fromEntries(files.map(f=>[f.relative,Buffer.from(f.base64,"base64").toString("utf8")]));
function mock({view,style}){
  const now=()=>Date.parse("2026-12-28T18:30:00Z"),headers={date:new Date(now()).toUTCString()};
  const replies=["Operations Pending",view+" "+style+" src/base.css",
    '{"status":"Pending","width":"216px","bg":"#17364d"}'];
  return {now,transport:async(url,init)=>{
    if(init.method==="GET")return Response.json({data:[{id:"deepseek-flash"}]},{headers});
    const req=JSON.parse(init.body),first=replies.length===3;
    check(first ? req.input[0].content[1].type==="input_image" :
      req.model==="deepseek-v4-pro" && typeof req.input==="string" && !init.body.includes("image/") &&
      (replies.length!==1 || req.input.includes("Paid->Pending") && req.text?.format.type==="json_object"),"REACT_MOCK");
    return Response.json({status:"completed",usage:{input_tokens:first?920:150,output_tokens:first?8:Math.min(req.max_output_tokens,58)},
      output:[{type:"message",role:"assistant",content:[{type:"output_text",text:replies.shift()}]}]},{headers});
  }};
}

export async function reactTrial({projectPath,root,ledger,key,pricing,guard,local}){
  const resume=!local && process.env.LCODEX_REACT_CHECKPOINT;
  check(!resume || /^react-[a-f0-9-]{36}$/.test(resume),"REACT_CHECKPOINT_ID");
  const trial=resume || "react-"+randomUUID(),report=path.resolve(local?root:".local/reports",resume?trial+"-resume-"+randomUUID():trial);
  const state=path.resolve(".local/state"),name=trial+".json";
  const saved=resume && selectedCheckpoint(state,trial,ledger.trialUsage(trial).used);
  mkdirSync(report);
  const fixture=createConsole(resume?saved.ids:undefined);
  writeTree(projectPath,fixture.initial);
  const oracle=await reactOracle(fixture,report);
  const {pixels,width,height,image}=oracle.reference;
  const measure=analyzePixels(pixels,width,height);
  check(measure?.rail && measure.railColor,"REACT_MEASURE");
  const ws=await prepareReviewWorkspace(projectPath,root,guard);
  try {
    const capture=async()=>{
      const shot=await guard.captureWorkspace(ws.workspace,path.basename(ws.taskDirectory));
      check(!shot.excluded.length,"REACT_EXCLUDED");
      return shot.files.filter(f=>f.relative!==ws.rootMarker);
    };
    const files=await capture();
    let tree=decode(files);
    check(equal(tree,fixture.initial),"REACT_CAPTURE");
    const visual=visualEntries(files);
    const index=projectIndex(Object.keys(tree),"React screenshot",true,undefined,visual);
    const ask=dashboardClient({ledger,trial,key,pricing,...(local?mock(fixture):{})});
    const preflight=(...requests)=>log({trial,local,preflight:forecast(ledger,trial,requests),available:ledger.trialUsage(trial).available});
    const plan=words=>readPrompt(index,tree["src/main.tsx"],words);
    const sourceHash=contentHash(Buffer.from(JSON.stringify(fixture.initial))),pngHash=contentHash(image.toPNG());
    if(resume)check(saved.sourceHash===sourceHash && saved.pngHash===pngHash,"REACT_CHANGED");
    else preflight(envelope(vision,true),compactPro(plan("x".repeat(80)),"inspect"));
    const labels=resume?saved.labels:await ask("vision",vision,image.toPNG().toString("base64"));
    check(/^[A-Za-z]{1,20}\s+[A-Za-z]{1,20}$/.test(labels),"REACT_LABELS");
    const [title,button]=labels.split(/\s+/);
    const goal="h1 "+title+" button "+button+" sidebar "+measure.rail.w+"px "+measure.railColor;
    const pro=(phase,prompt)=>ask(phase,prompt,undefined,false,true);
    const opened=selectFiles(resume?saved.opened.join(" "):await pro("inspect",plan(goal)),index);
    if(!local && !resume)writeFileSync(privatePath(state,name),JSON.stringify({trial,phase:"selected",
      ids:fixture.ids,used:ledger.trialUsage(trial).used,sourceHash,pngHash,labels,opened}),{flag:"wx"});
    log({opened,goal});
    // Follow the imported predicate from the opened view, not an oracle path.
    const module=opened.map(n=>tree[n].match(/import \{pick\} from "\.\/(\w+)\.js"/)?.[1]).find(Boolean);
    const logic=visual.find(n=>n==="src/"+module+".ts");
    check(logic && index.includes(logic),"REACT_FILTER_SOURCE");
    const controls=inspectControls(opened,tree);
    const repair=m=>repairPrompt(m,controls,measure,tree[logic]);
    preflight(compactPro(repair({label:button,actual:controls.button}),"repair"));
    async function applyRound(pairs,scope,stage){
      const next=patchLiterals(pairs,tree,scope);
      check(equal(decode(await capture()),tree),"REACT_CONFLICT");
      for(const file of scope)if(next[file]!==tree[file])writeFileSync(path.join(ws.workspace,file),next[file]);
      tree=decode(await capture());
      check(equal(tree,next),"REACT_RELOAD");
      return oracle.test(tree,stage);
    }
    // Consume the checkpoint before the first write, even if we crash before
    // the next reservation. Never replay a previous mutation from this state.
    if(!local)consumeSelection(state,trial,ledger.trialUsage(trial).used,sourceHash,pngHash);
    const first=await applyRound([[controls.heading,title],[controls.button,button]],opened.filter(n=>n.endsWith(".tsx")),"round1");
    const failure=first.metrics.find(m=>!m.filterOK);
    check(failure?.actual && !first.visual,"REACT_NO_FAILURE");
    const answer=await pro("repair",repair(failure));
    const pairs=repairEdits(answer,controls,tree[logic]);
    const fixed=await applyRound(pairs,[logic,...opened.filter(n=>n.endsWith(".css"))],"round2");
    check(fixed.behavior && fixed.visual && equal(tree,fixture.target),"REACT_ACCEPTANCE");
    const review=await ws.seal();
    const paths=review.changes.map(c=>c.relative);
    check(equal(decode((await guard.capture(projectPath)).files),fixture.initial) &&
      paths.length===3 && review.changes.every(c=>c.kind==="modify" &&
        c.before===contentHash(Buffer.from(fixture.initial[c.relative])) &&
        c.after===contentHash(Buffer.from(tree[c.relative]))),"REACT_REVIEW");
    const applied=await ws.apply(review.id,paths);
    check(applied.length===paths.length && applied.every(r=>r.status==="applied"),"REACT_APPLY");
    const actual=decode((await guard.capture(projectPath)).files);
    check(equal(tree,actual),"REACT_APPLIED_MISMATCH");
    const final=await oracle.test(actual,"after");
    check(final.visual && final.behavior,"REACT_FINAL");
    writeTree(path.join(report,"result"),actual);
    log({report:path.basename(report),reviewed:true,applied:paths,used:ledger.trialUsage(trial).used});
  } finally {ws.close();}
}
