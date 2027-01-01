import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import electron from "electron";
import { BudgetLedger } from "../dist/validation/budget.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { proPreflight } from "./react-pro-budget.mjs";
import { taskHeadroom } from "../dist/src/shared/execution.js";

for(const pages of process.env.LCODEX_PUBLIC_PAGES?[false,true,"blind"]:[false])test("mock Flash high uses the real engine to repair and retest under one budget: "+(pages==="blind"?"blind pagination":pages?"published pagination":"routed React"),{timeout:145000},async()=>{
  const run=createRunDirectory("dashboard mock");
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
    /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA)$/i.test(k)));
  if(pages)env.LCODEX_PUBLIC_PAGES=process.env.LCODEX_PUBLIC_PAGES;
  const action=pages==="blind"?"deepseek-pages-blind-local":pages?"deepseek-pages-pro-local":"deepseek-react-pro-local";
  const {stdout}=await promisify(execFile)(electron,["tests/media-live.mjs",action,run.root],
    {env:{...env,TEMP:run.root,TMP:run.root},windowsHide:true,timeout:135000});
  const rows=stdout.split(/\r?\n/).filter(s=>s.startsWith("{")).map(s=>JSON.parse(s));
  const pro=rows.find(r=>r.stage==="flash-code");
  if(pages==="blind")assert.ok(rows.some(r=>r.blind && r.color && r.arc && r.labels && r.shared));
  if(pages==="blind"){
    const report=rows.find(r=>r.adjacent===4);
    assert.equal(report.diffs[1],3);
    console.log("radius controls",report.diffs);
  }
  assert.deepEqual(pro.checks,[1,1,0]);
  assert.equal(pro.repair,true);
  assert.equal(pro.edits,2);
  assert.equal(pro.inspected,pages?2:3);
  assert.ok(pro.reads>0);
  assert.equal(pro.requests,7);
  assert.ok(rows.some(r=>r.local && r.verified && r.applied===(pages?2:3)));
  assert.ok(rows.some(r=>r.stage==="after"&&r.behavior&&r.visual));
  run.cleanup();
});

test("a combined screenshot experiment retains both limits across ledger reopen",()=>{
  const run=createRunDirectory("pro budget"),file=path.join(run.root,"mock.jsonl");
  BudgetLedger.initialize(file);
  const start=proPreflight(file);
  let l=new BudgetLedger(file);
  try {
    l.restrictExperiment(start);
    l.settle(l.reserve("media",50000),10000);l.close();
    l=new BudgetLedger(file);
    assert.throws(()=>l.restrictExperiment({...start,identity:"other"}),/INVALID/);
    l.restrictExperiment(start);
    assert.throws(()=>l.restrictExperiment(start),/INVALID/);
    assert.equal(l.trialUsage("desktop").requestCap,7);
    assert.equal(l.trialUsage("desktop").available,990000);
    assert.throws(()=>l.reserve("desktop",990001),/TRIAL_LIMIT/);
    for(let i=0;i<7;i++)l.settle(l.reserve("desktop",10000),1000);
    assert.throws(()=>l.reserve("other",1),/REQUEST_LIMIT/);
    assert.equal(l.summary().requests,8);
    assert.equal(l.summary().committedMicros,17000);
  }finally{l.close();run.cleanup();}
});
test("reserve both requests and money for cold follow-up without resetting the original experiment",()=>{
  const run=createRunDirectory("followup budget"),file=path.join(run.root,"mock.jsonl");
  BudgetLedger.initialize(file);
  let l=new BudgetLedger(file);
  try{
    const start={identity:l.identity(),requests:0,committedMicros:0};
    for(const args of [[8,0],[1,1000000],[-1,0],[0,-1]])assert.throws(()=>l.restrictExperiment(start,...args),/INVALID/);
    l.restrictExperiment(start,2,300000);
    assert.equal(l.trialUsage("first").requestCap,6);
    assert.equal(l.trialUsage("first").available,700000);
    assert.throws(()=>l.reserve("first",700001),/TRIAL_LIMIT/);
    for(let i=0;i<6;i++)l.settle(l.reserve("first",100000),100000);
    assert.throws(()=>l.reserve("another",1),/REQUEST_LIMIT/);
    l.close();
    l=new BudgetLedger(file);l.restrictExperiment(start);
    assert.equal(l.trialUsage("followup").requestCap,2);
    assert.equal(l.trialUsage("followup").available,400000);
    l.settle(l.reserve("followup",200000),200000);
    l.settle(l.reserve("followup",200000),200000);
    assert.throws(()=>l.reserve("again",1),/REQUEST_LIMIT/);
  }finally{l.close();run.cleanup();}
});
test("insufficient development balance fails before credentials or image upload",()=>{
  const run=createRunDirectory("pro budget"),file=path.join(run.root,"mock.jsonl");
  BudgetLedger.initialize(file);
  let l=new BudgetLedger(file);
  try{
    for(let i=0;i<10;i++){
      const cost=i===9?998479:1000000;
      l.settle(l.reserve("previous-"+i,cost),cost);
    }
    const before=l.summary();l.close();
    assert.throws(()=>proPreflight(file),/BUDGET_TOTAL_LIMIT/);
    l=new BudgetLedger(file);
    assert.deepEqual(l.summary(),before);
    assert.equal(taskHeadroom(10,9.998479).missing,248479);
    assert.equal(taskHeadroom(10,9.75).missing,0);
  } finally {l.close();run.cleanup();}
});
