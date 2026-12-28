import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import electron from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { BudgetLedger } from "../dist/validation/budget.js";
import { checkClock, dashboardClient, envelope, forecast } from "./dashboard-meter.mjs";
import { parseTheme, cssPrompt, visualRoles, visionPrompt } from "./dashboard-css.mjs";
import { initial, rules, goal } from "./vision-dashboard.mjs";

const clock=Date.parse("2026-12-28T17:00:00Z");
const utc=ms=>new Date(ms).toUTCString();
test("off-peak requires agreement of local and service clocks with a full hour guard",()=>{
  for(let hour=0;hour<24;hour++) {
    const at=clock+(hour-1)*3600000;
    if(hour<8 || hour>=19) checkClock(utc(at),at);
    else assert.throws(()=>checkClock(utc(at),at),/OFFPEAK/);
  }
  for(const stamp of ["",null,utc(clock-30000),utc(clock+30000)])assert.throws(()=>checkClock(stamp,clock),/CLOCK/);
});

test("refuse extra CSS, missing variables, duplicate properties, invalid colors and ambiguous roles",()=>{
  const valid=":root{"+rules(initial)+"}";
  assert.deepEqual(parseTheme(valid),initial);
  for(const bad of [valid.slice(0,-1),valid+" body{}",valid.replace("--rail","--other"),valid.replace("148px","90px"),
    valid.replace("}",";--gap:8px}"),valid.replace(initial.ink,"url(https://example.org)")]) assert.throws(()=>parseTheme(bad));
  const colors=[goal.accent,goal.bars];
  for(const bad of [["Meridian",4,2,4,goal.bars,goal.bars],["App",4,2,4,...colors],["Meridian",4,2,3,...colors]])
    assert.throws(()=>visualRoles(JSON.stringify(bad),colors));
});

test("preflight protects both requests at the exact prior balance",()=>{
  const run=createRunDirectory("forecast"),file=path.join(run.root,"ledger");
  BudgetLedger.initialize(file);
  const ledger=new BudgetLedger(file);
  try {
    for(let i=0;i<10;i++) {
      const cost=i===9?979467:1000000;
      ledger.settle(ledger.reserve("fixture-"+i,cost),cost);
    }
    const image=envelope(visionPrompt([goal.accent,goal.bars]),true);
    const css=envelope(cssPrompt(goal),false);
    assert.equal(forecast(ledger,"fixture",[image,css]),20196);
    assert.throws(()=>forecast(ledger,"fixture",[image,css,image]),/BUDGET_TOTAL_LIMIT/);
    assert.equal(ledger.summary().requests,10);
  } finally {ledger.close();run.cleanup();}
});

for(const fault of ["clock","truncated","unknown","network","overrun"])test("no repeat after "+fault,async()=>{
  const run=createRunDirectory("mock client"),file=path.join(run.root,"ledger");
  BudgetLedger.initialize(file);
  const ledger=new BudgetLedger(file);
  let posted=0;
  const headers={date:utc(clock+(fault==="clock"?60000:0))};
  try {
    const ask=dashboardClient({ledger,key:"sk-synthetic-dashboard-test",trial:"fixture",pricing:{requireCurrent:()=>"2026-12-29"},
      now:()=>clock,transport:async(url,init)=>{
        if(init.method==="GET")return Response.json({data:[{id:"deepseek-flash"}]},{headers});
        posted++;
        if(fault==="network")throw Error("offline");
        return Response.json({status:"incomplete",usage:fault==="unknown"?undefined:
          {input_tokens:101,output_tokens:fault==="overrun"?5000:100}},{headers});
      }});
    await assert.rejects(ask("css",cssPrompt(goal)));
    assert.equal(posted,Number(fault!=="clock"));
    assert.equal(ledger.summary().pending,Number(["network","unknown"].includes(fault)));
    if(fault==="truncated")assert.equal(ledger.summary().committedMicros,1805);
    if(fault==="overrun")assert.ok(ledger.summary().overrun);
  } finally {ledger.close();run.cleanup();}
});

test("mock recognition, Pro CSS, protected four-region review, apply and image readback", {timeout:90000},async()=>{
  const run=createRunDirectory("dashboard mock");
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    ["PATH","SYSTEMROOT","WINDIR","COMSPEC","PATHEXT","USERPROFILE","APPDATA","LOCALAPPDATA"].includes(key.toUpperCase())));
  const {stdout}=await promisify(execFile)(electron,["tests/media-live.mjs","deepseek-dashboard-flow-local",run.root],
    {env:{...env,TEMP:run.root,TMP:run.root},timeout:75000,windowsHide:true});
  const rows=stdout.split(/\r?\n/).filter(s=>s.startsWith("{")).map(s=>JSON.parse(s));
  assert.equal(rows.filter(r=>r.region).length,4);
  assert.equal(rows.filter(r=>r.readback && r.ok).length,4);
  assert.ok(rows.some(r=>r.readbackReserve===11610 && r.available>=r.readbackReserve));
  assert.ok(rows.some(r=>r.applied && r.reviewed && r.postApply.maxBox===0));
  assert.ok(rows.some(r=>r.pass && r.metrics.length===3));
  assert.ok(rows.some(r=>r.passed));
  run.cleanup();
});
