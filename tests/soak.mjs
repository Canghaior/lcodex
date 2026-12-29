// Explicit, non-billable Windows endurance check. Not part of node --test.
// One driver stays alive. Each batch starts a fresh isolated local profile.
import assert from "node:assert/strict";
import { mkdirSync,readFileSync,writeFileSync,appendFileSync,statfsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { WindowsFileGuard } from "../dist/validation/windows-file-guard.js";
import { Tasks } from "../dist/src/main/engine/tasks.js";
import { AppStore } from "../dist/src/main/storage/store.js";
import { Pricing } from "../dist/src/main/storage/pricing.js";
import { BudgetLedger } from "../dist/validation/budget.js";
import { inspectProject,newChat } from "../dist/src/main/projects/projects.js";
import { responseFor } from "./plan-c-fixtures.mjs";

const full=process.argv[2]==="--two-hours";
const extended=process.argv[2]==="--extended";
const restart=process.argv[2]==="--restart";
const mixed=extended||restart||process.argv[2]==="--mixed";
const compactAt=extended?16:restart?6:0;
assert.ok(full || mixed || process.argv[2]==="--smoke");
const started=performance.now(),elapsed=()=>Math.round(performance.now()-started);
const report=path.resolve(".local/reports","soak-"+randomUUID()+".jsonl");
mkdirSync(path.dirname(report),{recursive:true});
writeFileSync(report,"",{flag:"wx"});
console.log(path.basename(report));
const log=data=>{
  const disk=statfsSync(".");
  const row={...data,elapsed:elapsed(),rssMiB:Math.round(process.memoryUsage().rss/1048576),
    freeMiB:Math.floor(disk.bavail*disk.bsize/1048576)};
  appendFileSync(report,JSON.stringify(row)+"\n");
  if(row.freeMiB<5120)throw Error("SOAK_DISK_LOW");
};
const runtime=path.resolve(".local/releases/win-unpacked/resources/runtimes");
let turns=0,recoveries=0,requests=0;
async function batch(count){
  const run=createRunDirectory("engine soak"),root=path.join(run.root,"desktop"),workspace=path.join(run.root,"sample");
  for(const dir of ["home","temp","profile/roaming","profile/local/Packages"])mkdirSync(path.join(root,dir),{recursive:true});
  mkdirSync(workspace);
  const file=path.join(workspace,"value.js"),read=()=>readFileSync(file,"utf8").trim();
  writeFileSync(file,String(turns)+"\n");
  const shell=path.join(runtime,"powershell/pwsh.exe"),ledgerFile=path.join(root,"mock.jsonl");
  BudgetLedger.initialize(ledgerFile,undefined,"personal");
  let guard=new WindowsFileGuard(shell,root),store=new AppStore(root),pricing=new Pricing(root,true);
  let project=await inspectProject(workspace,guard),chat=newChat(project.id);
  chat.mode="write";store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();
  pricing.confirm();
  let calls=0,turn=0,verify="",fault=false,passed=false,compacting=false,peakBytes=0;
  const createTasks=()=>new Tasks({root,store,guard,shell,pricing,ledgerFile,budgetScope:"personal",provider:"deepseek",
    engine:path.join(runtime,"codex/bin/codex.exe"),node:path.join(runtime,"node/node.exe"),notify(){},
    credentials:{read:async()=>"sk-synthetic-engine-soak"},
    fetchImpl:async(_,init)=>{
      const n=++requests,body=JSON.parse(init.body);
      assert.equal(body.reasoning.effort,"high");
      const bytes=Buffer.byteLength(init.body);
      peakBytes=Math.max(peakBytes,bytes);
      if(compacting){
        assert.equal(body.tools.length,0);
        assert.equal(body.tool_choice,"none");
        const history=JSON.stringify(body.input);
        assert.ok(history.includes("proof-of-turn-"+turns));
        assert.ok(history.includes("proof-of-turn-1\""));
        log({compaction:true,bytes,turns,requests,folded:history.includes("Historical sandbox rules")});
        return responseFor({id:"summary"+n,type:"message",role:"assistant",status:"completed",
          content:[{type:"output_text",text:"checkpoint-after-review proof-of-turn-"+turns+". Continue only the next change.",annotations:[]}]},n);
      }
      if(compactAt && turn===compactAt+1)assert.ok(init.body.includes("checkpoint-after-review"));
      if(turn>1)assert.ok(JSON.stringify(body.input).includes("proof-of-turn-"+turns));
      ++calls;
      const inject=fault && calls===2;
      const truncated=!!inject && fault==="truncated";
      const step=calls-Number(fault && calls>=3);
      assert.ok(step<=4);
      const tool={id:"i"+n,call_id:"c"+n,status:"completed"};
      const item=step===2?{...tool,type:"custom_tool_call",name:"apply_patch",
        input:"*** Begin Patch\n*** Update File: value.js\n@@\n-"+turns+"\n+"+(truncated?"DISCARD":turns+1)+"\n*** End Patch"}:
        step===4?{id:"i"+n,type:"message",role:"assistant",status:"completed",
          content:[{type:"output_text",text:"proof-of-turn-"+(turns+1),annotations:[]}]}:
        {...tool,type:"function_call",name:"exec_command",arguments:JSON.stringify({cmd:verify})};
      if(inject && fault==="batch")return responseFor(Array.from({length:5},(_,j)=>({
        type:"function_call",name:"exec_command",id:"bad"+n+"-"+j,call_id:"too-many-"+n+"-"+j,status:"completed",
        arguments:JSON.stringify({cmd:"Get-Content value.js"})
      })),n);
      if(inject && fault==="context")return responseFor({...item,input:item.input.replace("-"+turns+"\n","-ABSENT_LINE\n")},n);
      const reply=responseFor(item,n,truncated);
      if(!truncated)return reply;
      return new Response((await reply.text()).replace('"status":"incomplete"','"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}'),{headers:reply.headers});
    }});
  let tasks=createTasks();
  // Only the synthetic API driver survives. Rebuild all task and storage
  // objects from the on-disk profile, with no simulated request on reopen.
  async function reload(stage){
    const before=requests,previous=JSON.parse(JSON.stringify(chat)),value=read();
    await tasks.stopAll();
    tasks.suspendReviews();
    store=new AppStore(root);
    guard=new WindowsFileGuard(shell,root);
    pricing=new Pricing(root,true);
    tasks=createTasks();
    assert.equal(store.activeChatId,previous.id);
    chat=store.chat(previous.id);
    project=store.projects.find(p=>p.id===previous.projectId);
    assert.equal(project.path,workspace);
    if(stage==="review"){
      assert.equal(chat.execution,"reconcile");
      assert.equal(chat.error,"REVIEW_REOPEN_REQUIRED");
      assert.equal(chat.reviewId,previous.reviewId);
      await tasks.reopenReview(chat,project);
    }
    assert.equal(chat.execution,"ended",chat.error??"SOAK_REOPEN");
    assert.deepEqual(chat.tools,previous.tools);
    assert.deepEqual(chat.changes,previous.changes);
    assert.equal(chat.verification,"passed");
    assert.equal(chat.historyCompacted,previous.historyCompacted);
    assert.equal(read(),value);
    assert.equal(requests,before);
    assert.equal(tasks.budget().pending,0);
    log({reload:stage,turn,requests});
  }
  try{
    for(turn=1;turn<=count;turn++){
      if(full)await delay(Math.max(0,turns*120000-elapsed()));
      const begin=elapsed();
      peakBytes=0;calls=0;fault=mixed?[false,"truncated","context","batch"][(turn-1)%4]:turn===2?"truncated":false;
      verify="if ((Get-Content -Raw value.js).Trim() -eq '"+(turns+1)+"') { exit 0 } else { exit 1 }";
      store.setVerificationCommand(project,verify,store.verificationSettings(project).revision);
      await tasks.start(chat,project,"Advance value to "+(turns+1)+" and verify.",undefined,"standard");
      while(tasks.busy() && elapsed()-begin<100000)await delay(150);
      assert.equal(tasks.busy(),false);
      assert.equal(chat.execution,"ended",chat.error??"SOAK_END");
      assert.equal(chat.baselineExit,1);assert.equal(chat.verification,"passed");
      assert.equal(calls,4+Number(!!fault));assert.equal(chat.changes.length,1);
      assert.deepEqual(chat.tools.filter(t=>t.title===verify).map(t=>t.exitCode),[1,0]);
      assert.equal(!!chat.stats.replannedBatch,fault==="batch");
      assert.equal(!!chat.stats.replannedPatch,fault==="context");
      assert.equal(!!chat.stats.retryTruncation,fault==="truncated");
      assert.equal(read(),String(turns));assert.ok(chat.reviewId);
      if(restart && [2,6,7,12].includes(turn))await reload("review");
      await tasks.apply(chat,project,chat.reviewId,["value.js"]);
      assert.equal(read(),String(turns+1));assert.equal(tasks.budget().pending,0);
      turns++;recoveries+=Number(!!fault);
      log({turns,requests,recoveries,fault,peakBytes,activeMs:elapsed()-begin});
      if(restart && [4,10,12].includes(turn))await reload("applied");
      if(compactAt && turns===compactAt){
        const before=requests;
        const evidence=structuredClone(chat.tools);
        compacting=true;
        try{await tasks.compactHistory(chat,project);}finally{compacting=false;}
        assert.equal(requests,before+1);
        assert.equal(chat.historyCompacted,true);
        assert.equal(tasks.budget().pending,0);
        assert.deepEqual(chat.tools,evidence);
        assert.equal(read(),String(turns));
        if(restart)await reload("compacted");
      }
    }
    passed=true;
  }finally{await tasks.stopAll();if(passed)run.cleanup();}
}
try{
  log({full,mixed,extended,restart,start:new Date().toISOString()});
  if(mixed)await batch(extended?32:restart?12:18);
  else while(turns<(full?61:2))await batch(full?Math.min(6,61-turns):2);
  if(full)assert.ok(elapsed()>=7200000);
  log({complete:true,turns,requests,recoveries});
  console.log({turns,requests,recoveries,elapsed:elapsed()});
}catch(error){log({complete:false,turns,requests,recoveries});throw error;}
