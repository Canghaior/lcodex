import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {mkdirSync} from "node:fs";
import {WindowsFileGuard} from "../dist/validation/windows-file-guard.js";
import {BudgetLedger} from "../dist/validation/budget.js";
import {createRunDirectory} from "../dist/validation/run-directory.js";
import {Pricing} from "../dist/src/main/storage/pricing.js";
import {responseFor} from "./plan-c-fixtures.mjs";
import {sourceCase,upstreamTrial} from "./upstream-modules.mjs";
import {crossFileCases} from "./cross-file-cases.mjs";

const base=path.resolve(".local/releases/win-unpacked/resources/runtimes");
const runtime={shell:path.join(base,"powershell/pwsh.exe"),node:path.join(base,"node/node.exe"),engine:path.join(base,"codex/bin/codex.exe")};
const exec=cmd=>({type:"function_call",name:"exec_command",arguments:JSON.stringify({cmd})});
const verify=exec("node --test; exit $LASTEXITCODE");
for(const name of Object.keys(crossFileCases))test("published sources, simulated Flash, real isolated repair and retest: "+name,{timeout:155000},async()=>{
  const run=createRunDirectory("multi package"),root=path.join(run.root,"desktop"),projectPath=path.join(run.root,"sample");
  for(const dir of ["home","temp","profile/roaming","profile/local/Packages"])mkdirSync(path.join(root,dir),{recursive:true});
  mkdirSync(projectPath);
  const ledgerFile=path.join(root,"mock.jsonl"),guard=new WindowsFileGuard(runtime.shell,root),pricing=new Pricing(root,false,"deepseek");
  const twice=name==="lodash-arrays";
  // Only the local simulated personal profile exercises an eleven-call repair.
  // Every live case stays on the capped development ledger.
  if(twice)BudgetLedger.initialize(ledgerFile,{totalMicros:10000000,trialMicros:3000000,requestsPerTrial:8},"personal");
  else BudgetLedger.initialize(ledgerFile);
  pricing.confirm();
  const {initial,target}=sourceCase(name);
  const changed=Object.keys(initial).filter(file=>initial[file]!==target[file]);
  assert.equal(changed.length,crossFileCases[name].faults.length);
  const patch=(...files)=>({type:"custom_tool_call",name:"apply_patch",input:["*** Begin Patch",...files.flatMap(file=>{
    const lines=initial[file].split("\n"),expected=target[file].split("\n");
    const diff=lines.flatMap((line,i)=>expected[i]===line?[]:["-"+line,"+"+expected[i]]);
    assert.equal(diff.length,2);
    return ["*** Update File: "+file,"@@",...diff];
  }),"*** End Patch"].join("\n")});
  const steps=[verify,["behavior.test.mjs",...changed].map(file=>exec("Get-Content "+file)),
    patch(changed[0]),verify,patch(...changed.slice(1)),verify,
    {type:"message",role:"assistant",content:[{type:"output_text",text:"Both checks passed in isolation.",annotations:[]}]}];
  const falseClaim=name==="js-yaml" || twice;
  if(falseClaim)steps.splice(4,0,{type:"message",role:"assistant",content:[{type:"output_text",text:"All tests passed.",annotations:[]}]});
  if(twice)steps.splice(5,1,patch(changed[1]),verify,structuredClone(steps[4]),patch(changed[2]));
  const resumed=name==="xmlbuilder";
  if(resumed){
    steps.splice(2,4,patch(...changed),verify);
    steps.push(verify,structuredClone(steps.at(-1)));
  }
  const total=steps.length;
  let n=0;
  const fetchImpl=async(url,init)=>{
    const body=JSON.parse(init.body);
    assert.equal(body.model,"deepseek-flash");
    assert.equal(body.reasoning.effort,"high");
    if(n===5 && falseClaim || n===8 && twice)assert.match(body.input.at(-1).content,/configured check failed after your patch/);
    if(resumed && n===5)assert.match(body.input.at(-1).content,/still match the reviewed revisions for #1/);
    if(!resumed && (n===4||n===total-1)){
      const last=body.input.filter(i=>i.type==="function_call_output").at(-1);
      assert.match(last.output,new RegExp("Process exited with code "+(n===4?1:0)));
      if(n===4)assert.match(body.input.at(-1).content,/Fewer tests are failing/);
    }
    const step=steps[n++];
    assert.ok(step);
    const tool=(v,i)=>({...v,id:"s"+n+"-"+i,...(v.name?{call_id:"call"+n+"-"+i}:{}),status:"completed"});
    return responseFor(Array.isArray(step)?step.map(tool):tool(step,0),n);
  };
  const result=await upstreamTrial({name,mockPersonal:twice,root,projectPath,guard,runtime,pricing,ledgerFile,fetchImpl,
    credentials:{read:async()=>"sk-"+"synthetic-multifile-test"}});
  assert.deepEqual(result.checks,resumed?[1,0]:twice?[1,1,1,0]:[1,1,0]);
  if(twice)assert.deepEqual([result.reviews,result.failedVersions],[2,2]);
  assert.equal(result.repair,!resumed);
  assert.equal(result.edits,resumed?1:twice?3:2);
  assert.equal(result.inspected,changed.length);
  assert.deepEqual(result.changed,changed);
  assert.equal(n,total);
  assert.equal(!!result.correctedClaim,falseClaim);
  const ledger=new BudgetLedger(ledgerFile,twice?"personal":"development","CNY");
  try{
    const totals=ledger.summary();
    assert.equal(totals.requests,total);
    assert.equal(totals.pending,0);
    assert.ok(totals.committedMicros<=1000000);
  }finally{ledger.close();}
  run.cleanup();
});
