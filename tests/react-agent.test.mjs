import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import electron from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { writePrivate } from "../dist/validation/private-files.js";
import { visualEntries } from "../dist/src/main/engine/project-index.js";
import { compactPro } from "./dashboard-meter.mjs";
import { selectFiles, patchLiterals, repairEdits, inspectControls, repairPrompt, selectedCheckpoint, consumeSelection } from "./react-tools.mjs";
import { createConsole } from "./react-fixture.mjs";

test("React entry follows JS imports to captured TSX and MTS but prefers exact files and respects scope",()=>{
  const file=(relative,body="")=>({relative,kind:"text",base64:Buffer.from(body).toString("base64")});
  const files=[file("p/src/main.tsx",'import "./Desk.js";import("./load.mjs"); import "../../other.js"'),
    file("p/src/Desk.tsx",'import "./deep.css"'),file("p/src/deep.css"),file("p/src/load.mts",'import "./more.js"'),
    file("p/src/more.ts"),file("other.ts")];
  assert.deepEqual(visualEntries(files,"p"),["p/src/main.tsx","p/src/Desk.tsx","p/src/load.mts","p/src/deep.css","p/src/more.ts"]);
  assert.ok(!visualEntries([...files,file("p/src/Desk.js")],"p").includes("p/src/Desk.tsx"));
});

test("a selection checkpoint refuses stale usage, changed evidence and a second write",()=>{
  const run=createRunDirectory("React checkpoint"),trial="react-test";
  try {
    writePrivate(run.root,trial+".json",JSON.stringify({trial,phase:"selected",used:100,sourceHash:"tree",pngHash:"image"}));
    assert.throws(()=>selectedCheckpoint(run.root,trial,101),/STALE/);
    assert.throws(()=>consumeSelection(run.root,trial,100,"other","image"),/CHANGED/);
    assert.throws(()=>consumeSelection(run.root,trial,100,"tree","other"),/CHANGED/);
    consumeSelection(run.root,trial,100,"tree","image");
    assert.throws(()=>consumeSelection(run.root,trial,100,"tree","image"),/STALE/);
  } finally {run.cleanup();}
});
test("compact Pro has a fixed ASCII and output envelope and cannot include a tool",()=>{
  for(const [phase,max] of [["inspect",32],["repair",34]]){
    const {body,bound,reserve}=compactPro("hello",phase);
    assert.equal(body.max_output_tokens,max);
    assert.equal(body.model,"deepseek-v4-pro");
    assert.equal(body.tools,undefined);
    assert.equal(bound,Buffer.byteLength(JSON.stringify(body))+128);
    assert.equal(reserve,Math.ceil((9*bound+27*max)/2));
  }
  for(const bad of ["","a".repeat(701),"x\0","非ASCII"])assert.throws(()=>compactPro(bad,"inspect"));
  assert.throws(()=>compactPro("text",256));
});
test("only unambiguous literal TSX, status and CSS edits to read files",()=>{
  const {initial,view,logic,style}=createConsole();
  const scope=[view,style];
  assert.deepEqual(selectFiles(scope.join(" "),Object.keys(initial)),scope);
  for(const name of ["../secret","__proto__","package.json",view+" "+view])assert.throws(()=>selectFiles(name,Object.keys(initial)));
  assert.throws(()=>patchLiterals([["Paid","Pending"]],initial,[view,logic]));
  const c=inspectControls(scope,initial);
  const prompt=repairPrompt({label:"Pending",actual:"Paid"},c,{rail:{w:216},railColor:"#17364d"},initial[logic]);
  assert.equal(compactPro(prompt,"repair").reserve,2142);
  assert.equal(compactPro(prompt,"repair").body.text.format.type,"json_object");
  for(const patch of ['{"status":"Pending","width":"216px"}','{"status":"Pending","width":216,"bg":"#17364d","bg":"#123456"}',
    '{"status":"run()","width":216,"bg":"#17364d"}','{"status":"Pending","width":216,"bg":"url(x)"}'])
    assert.throws(()=>repairEdits(patch,c,initial[logic]));
  assert.throws(()=>patchLiterals([["162px","216px"],["162px","211px"]],initial,scope));
  assert.throws(()=>patchLiterals([["Desk","Inject"]],initial,scope));
  assert.throws(()=>patchLiterals([["row","rows"]],initial,scope));
  const fixes=repairEdits('{"status":"Pending","width":216,"bg":"#17364d"}',c,initial[logic]);
  const next=patchLiterals(fixes,initial,[logic,style]);
  assert.equal(next[style].match(/216px/g).length,2);
  assert.ok(initial[style].includes("162px"));
});

test("mock React task builds in isolation, detects wrong rows and repairs CSS and predicate before review",{timeout:120000},async()=>{
  const run=createRunDirectory("dashboard mock");
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
    /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA)$/i.test(k)));
  const {stdout}=await promisify(execFile)(electron,["tests/media-live.mjs","deepseek-react-local",run.root],
    {env:{...env,TEMP:run.root,TMP:run.root},windowsHide:true,timeout:110000});
  const rows=stdout.split(/\r?\n/).filter(s=>s.startsWith("{")).map(s=>JSON.parse(s));
  let balance=9207;
  for(const row of rows){
    if(row.preflight)assert.ok(row.preflight<=balance);
    if(row.phase)balance-=row.used;
  }
  assert.deepEqual(rows.filter(r=>r.phase).map(r=>r.phase),["vision","inspect","repair"]);
  const first=rows.find(r=>r.stage==="round1");
  assert.ok(!first.visual && first.metrics.every(m=>!m.filterOK));
  assert.ok(rows.find(r=>r.stage==="after").metrics.every(m=>m.filterOK && m.identical && !m.overflow));
  assert.ok(rows.some(r=>r.reviewed && r.applied.length===3));
  run.cleanup();
});
