import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { BudgetLedger, P1_LIMITS } from "../dist/validation/budget.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { sendBoundedModel } from "../dist/validation/deepseek-request.js";
import { WorkEvidence } from "../dist/src/main/engine/work-evidence.js";
import { desktopCommandContract } from "../dist/validation/desktop-command-contract.js";
import { responseFor } from "./plan-c-fixtures.mjs";

test("personal Flash amount preference is append-only, reversible and separate from development", () => {
  const run = createRunDirectory("personal flash budget");
  const file = path.join(run.root, "usage.jsonl");
  BudgetLedger.initialize(file, P1_LIMITS, "personal");
  let ledger = new BudgetLedger(file,"personal");
  try {
    ledger.settle(ledger.reserve("first",2000),1000);
    const old = readFileSync(file);
    ledger.disableAmountCap("CNY");
    assert.deepEqual(readFileSync(file).subarray(0,old.length),old);
    ledger.close(); ledger = new BudgetLedger(file,"personal");
    assert.equal(ledger.trialUsage("next").available,null);
    const id=ledger.reserve("next",20_000_000);
    assert.throws(()=>ledger.reserve("later",1),/PENDING/);
    ledger.settle(id,11_000_000);
    ledger.configure(P1_LIMITS);
    ledger.close(); ledger = new BudgetLedger(file,"personal");
    assert.equal(ledger.summary().committedMicros,11_001_000);
    assert.throws(()=>ledger.reserve("later",1),/TOTAL_LIMIT/);
    const dev = path.join(run.root,"dev.jsonl");
    BudgetLedger.initialize(dev); ledger.close(); ledger = new BudgetLedger(dev);
    assert.throws(()=>ledger.disableAmountCap("CNY"),/CONFIGURATION_REFUSED/);
  } finally {ledger.close();run.cleanup();}
});

test("expanded output crosses old token and wire limits and still validates fully",async()=>{
  const run=createRunDirectory("flash stream");
  const file = path.join(run.root,"mock.jsonl");
  BudgetLedger.initialize(file,P1_LIMITS,"personal");
  const ledger=new BudgetLedger(file,"personal");
  try {
    ledger.disableAmountCap("CNY");
    const base=responseFor({id:"msg",status:"completed",type:"message",role:"assistant",
      content:[{type:"output_text",text:"A".repeat(70000),annotations:[]}]},1);
    const wire=(": padding for transport test\n\n".repeat(70000)+(await base.text()))
      .replaceAll('"output_tokens":100','"output_tokens":12000').replaceAll('"total_tokens":150','"total_tokens":12050');
    const send=cap=>sendBoundedModel(ledger,"test","sk-synthetic-flash-only",{
      model:"deepseek-flash",input:[],tools:[],stream:true,store:false,reasoning:{effort:"high"},max_output_tokens:cap
    },async()=>new Response(wire,{headers:base.headers}),new AbortController().signal,262144,"deepseek",undefined,true);
    await assert.rejects(send(131073),/BOUNDS_REQUIRED/);
    const ok=await send(131072);
    assert.equal(ok.usage.outputTokens,12000);
    assert.equal(ledger.summary().requests,1);
    assert.equal(ledger.summary().committedMicros,96100);
    const contract=desktopCommandContract({workspace:run.root,shell:"pwsh",rootMarker:"marker",readOnlyAssets:[],readOnly:true,extendedOutput:true});
    assert.equal(contract.response(ok.wire,ok.response).batch.calls.length,0);
  } finally {ledger.close();run.cleanup();}
});

test("a confirmed distinct edit can allow recovery without claiming verification",async()=>{
  let version="base";
  const evidence=new WorkEvidence("",async()=>version,[],version);
  assert.equal(await evidence.takeEditRecovery(),true);
  assert.equal(await evidence.takeEditRecovery(),false);
  version="new";
  await evidence.record(undefined,true,"",null,true);
  assert.equal(await evidence.takeEditRecovery(),true);
  assert.equal(evidence.verification.current,false);
  version="base";
  await evidence.record(undefined,true,"",null,true);
  assert.equal(await evidence.takeEditRecovery(),false);
});
