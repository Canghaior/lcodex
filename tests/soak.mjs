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
const marathon=process.argv[2]==="--marathon";
const restart=marathon || process.argv[2]==="--restart";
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
  const protectedFile=path.join(workspace,"keep.js");
  if(restart)writeFileSync(protectedFile,"// original\n");
  const shell=path.join(runtime,"powershell/pwsh.exe"),ledgerFile=path.join(root,"mock.jsonl");
  BudgetLedger.initialize(ledgerFile,undefined,"personal");
  let guard=new WindowsFileGuard(shell,root),store=new AppStore(root),pricing=new Pricing(root,true);
  let project=await inspectProject(workspace,guard),chat=newChat(project.id);
  chat.mode="write";store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();
  pricing.confirm();
  let calls=0,turn=0,verify="",fault=false,passed=false,compacting=false,peakBytes=0;
  const recall=()=>restart && [11,15,18].includes(turn);
  const planned=()=>restart && turn>=6 && turn<=8;
  const objective="保留标记 PLAN_KEEP。每轮只做一项，完成后停止。\n1. 将 value.js 改为 6\n2. 下一轮改为 7\n3. 最后一轮改为 8\n4. 保留 keep.js";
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
      const faults=fault?fault.split("+"):[];
      const inject=faults[calls-2];
      const truncated=inject==="truncated";
      const step=calls-Math.min(faults.length,Math.max(0,calls-2));
      if(recall() && step===1)assert.match(body.input.at(-1).content,/still match the reviewed revisions for #1/);
      if(planned()){
        const system=body.input.at(-1).content;
        assert.match(system,/Task checklist \(4 items/);
        if(turn>6 && (step===1 || step===4))assert.match(system,/Files changed externally for #4/);
        assert.doesNotMatch(system,/PLAN_KEEP/);
        if(step===1)assert.match(system,/baseline/);
        if(step===3)assert.match(system,/Check the current change/);
        if(step===4){
          assert.match(system,/Compare each requirement/);
          assert.match(system,/#1 1\/1/);
        }
        if(turn>6)assert.equal(body.input.filter(item=>item.role==="user" &&
          JSON.stringify(item).includes("此前同一任务") && JSON.stringify(item).includes("PLAN_KEEP")).length,1);
        if(turn===7 && calls===4){
          assert.match(system,/previous generation reached/);
          assert.match(system,/previous patch/);
          assert.doesNotMatch(init.body,/ABSENT_LINE|DISCARD/);
        }
      }
      assert.ok(step<=4);
      const tool={id:"i"+n,call_id:"c"+n,status:"completed"};
      const item=step===2?{...tool,type:"custom_tool_call",name:"apply_patch",
        input:"*** Begin Patch\n*** Update File: value.js\n@@\n-"+turns+"\n+"+(truncated?"DISCARD":turns+1)+"\n*** End Patch"}:
        step===4?{id:"i"+n,type:"message",role:"assistant",status:"completed",
          content:[{type:"output_text",text:"proof-of-turn-"+(turns+1),annotations:[]}]}:
        {...tool,type:"function_call",name:"exec_command",arguments:JSON.stringify({cmd:verify})};
      if(inject==="batch")return responseFor(Array.from({length:5},(_,j)=>({
        type:"function_call",name:"exec_command",id:"bad"+n+"-"+j,call_id:"too-many-"+n+"-"+j,status:"completed",
        arguments:JSON.stringify({cmd:"Get-Content value.js"})
      })),n);
      if(inject==="context")return responseFor({...item,input:item.input.replace("-"+turns+"\n","-ABSENT_LINE\n")},n);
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
    assert.deepEqual(chat.stats.plan,previous.stats.plan);
    assert.deepEqual(chat.projectMemory,previous.projectMemory);
    assert.equal(Object.hasOwn(store.state({}).chats[0],"projectMemory"),false);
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
      if(restart && turn===7)fault="context+truncated";
      if(restart && turn===8)fault="batch+context";
      // User edit between two tasks, after the compaction reload. It must
      // still be reported on turn 8 despite a green check and review reload.
      if(restart && turn===7)writeFileSync(protectedFile,"// user edit\n");
      verify="if ((Get-Content -Raw value.js).Trim() -eq '"+(turns+1)+"') { exit 0 } else { exit 1 }";
      store.setVerificationCommand(project,verify,store.verificationSettings(project).revision);
      await tasks.start(chat,project,planned()?(turn===6?objective:"继续"):recall()?"1. 修改 value.js 为 "+turn+"\n2. 运行测试":"Advance value to "+(turns+1)+" and verify.",undefined,"standard");
      while(tasks.busy() && elapsed()-begin<100000)await delay(150);
      assert.equal(tasks.busy(),false);
      assert.equal(chat.execution,"ended",chat.error??"SOAK_END");
      assert.equal(chat.baselineExit,1);assert.equal(chat.verification,"passed");
      const faults=fault?fault.split("+"):[];
      assert.equal(calls,4+faults.length);assert.equal(chat.changes.length,1);
      assert.equal(!!chat.stats.plan,planned()||recall());
      if(recall()){
        assert.deepEqual(chat.stats.plan.projectRecall,{matched:[1],drifted:[]});
        assert.deepEqual(chat.stats.plan.results,["changed","checked"]);
      }
      if(planned()){
        assert.equal(chat.stats.plan.phase,"review");
        assert.equal(chat.stats.plan.inherited,turn>6);
        assert.equal(chat.stats.plan.results[3],turn===6?"preserved":"drift");
        assert.equal(chat.messages.find(m=>m.id===chat.stats.plan.messageId).text,objective);
      }
      assert.deepEqual(chat.tools.filter(t=>t.title===verify).map(t=>t.exitCode),[1,0]);
      assert.equal(!!chat.stats.replannedBatch,faults.includes("batch"));
      assert.equal(!!chat.stats.replannedPatch,faults.includes("context"));
      assert.equal(!!chat.stats.retryTruncation,faults.includes("truncated"));
      assert.equal(read(),String(turns));assert.ok(chat.reviewId);
      if(restart && [2,6,7,12,16,18].includes(turn))await reload("review");
      await tasks.apply(chat,project,chat.reviewId,["value.js"]);
      if(restart)assert.ok(chat.projectMemory);
      if(restart)assert.equal(readFileSync(protectedFile,"utf8"),turn>6?"// user edit\n":"// original\n");
      assert.equal(read(),String(turns+1));assert.equal(tasks.budget().pending,0);
      turns++;recoveries+=faults.length;
      log({turns,requests,recoveries,fault,peakBytes,activeMs:elapsed()-begin});
      if(restart && [4,10,12,14,17,18].includes(turn))await reload("applied");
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
  log({full,mixed,extended,restart,marathon,start:new Date().toISOString()});
  if(mixed)await batch(extended?32:marathon?18:restart?12:18);
  else while(turns<(full?61:2))await batch(full?Math.min(6,61-turns):2);
  if(full)assert.ok(elapsed()>=7200000);
  log({complete:true,turns,requests,recoveries});
  console.log({turns,requests,recoveries,elapsed:elapsed()});
}catch(error){log({complete:false,turns,requests,recoveries});throw error;}
