import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import electron from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { inspectSelection, patchStyles } from "../dist/validation/visual-agent.js";
import { projectIndex, visualEntries } from "../dist/src/main/engine/project-index.js";

const file=(relative,body)=>({relative,kind:"text",base64:Buffer.from(body).toString("base64")});
test("visual index follows captured frontend imports within the selected package despite noisy earlier files",()=>{
  const files=[
    ...Array.from({length:115},(_,n)=>file("app/lib/a"+n+".ts","")),
    file("app/index.html",'<link href="print.css" media="print" rel="stylesheet"><script src="/src/main.ts"></script>'),
    file("app/src/main.ts",'import { Router } from "./routes";import "./main.css?x"'),
    file("app/src/routes/index.tsx","import '../../view.css';import '../../../outside.css';import './not-here'"),
    file("app/src/main.css","@import url('./theme.css');"),file("app/src/theme.css",""),
    file("app/view.css",""),file("app/print.css",""),file("outside.css","")
  ];
  const visual=visualEntries(files,"app");
  assert.deepEqual(visual,["app/index.html","app/src/main.ts","app/src/routes/index.tsx","app/src/main.css","app/view.css","app/src/theme.css"]);
  const names=files.map(f=>f.relative);
  assert.ok(!projectIndex(names,"match screenshot",true,"app").includes("app/view.css"));
  const result=projectIndex(names,"app/lib/a88.ts",true,"app",visual);
  assert.equal(result[0],"app/lib/a88.ts");
  assert.ok(visual.every(name=>result.includes(name)));
  assert.equal(result.length,80);
});

test("reading and editing reject unlisted files, selectors, CSS payloads and partial responses",()=>{
  const name="ui/style.css";
  const before=".card{height:100px;background:#112233}\n";
  const opened=new Map([[name,before]]);
  assert.deepEqual(inspectSelection(JSON.stringify([name]),[name]),[name]);
  for(const names of [["../style.css"],["index.html"],[name,name],[]])
    assert.throws(()=>inspectSelection(JSON.stringify(names),[name,"index.html"]));
  const edit=[name,".card","height","144px"];
  for(const edits of [[["other.css",...edit.slice(1)]],[[name,".missing","height","20px"]],[[name,".card","gap","10px"]],
      [edit,edit],[[name,".card","height","130px;color:red"]],[[name,".card","background","url(https://example.org)"]]])
    assert.throws(()=>patchStyles(JSON.stringify(edits),opened));
  assert.throws(()=>patchStyles(JSON.stringify([edit]).slice(0,-1),opened));
  assert.equal(patchStyles(JSON.stringify([edit]),opened).get(name),before.replace("100px","144px"));
  assert.equal(opened.get(name),before);
});

test("mock agent selects three shuffled sheets, sees first visual error, fixes and applies from isolation",{timeout:100000},async()=>{
  const run=createRunDirectory("dashboard mock");
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    ["PATH","SYSTEMROOT","WINDIR","COMSPEC","PATHEXT","USERPROFILE","APPDATA","LOCALAPPDATA"].includes(key.toUpperCase())));
  const {stdout}=await promisify(execFile)(electron,["tests/media-live.mjs","deepseek-dispatch-local",run.root],
    {env:{...env,TEMP:run.root,TMP:run.root},windowsHide:true,timeout:90000});
  const rows=stdout.split(/\r?\n/).filter(s=>s.startsWith("{")).map(s=>JSON.parse(s));
  assert.ok(rows.some(r=>r.local && r.preflight<=12071));
  assert.equal(rows.find(r=>r.selected).activeSelected,3);
  assert.equal(rows.filter(r=>r.phase).length,3);
  assert.ok(rows.find(r=>r.stage==="round1").metrics.every(m=>m.changedPct>0));
  assert.ok(rows.find(r=>r.stage==="after").metrics.every(m=>!m.overflow && !m.changedPct));
  assert.ok(rows.some(r=>r.reviewed && r.applied.length===3));
  run.cleanup();
});
