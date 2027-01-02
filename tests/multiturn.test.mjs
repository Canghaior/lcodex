import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { WindowsFileGuard } from "../dist/validation/windows-file-guard.js";
import { Tasks } from "../dist/src/main/engine/tasks.js";
import { AppStore } from "../dist/src/main/storage/store.js";
import { Pricing } from "../dist/src/main/storage/pricing.js";
import { BudgetLedger } from "../dist/validation/budget.js";
import { inspectProject, newChat } from "../dist/src/main/projects/projects.js";
import { responseFor } from "./plan-c-fixtures.mjs";

for(const partial of ["API_HTTP_400","API_REQUEST_FAILED_USAGE_UNKNOWN","API_RESPONSE_INCOMPLETE","TASK_PATCH_CONTEXT_MISMATCH","TASK_TOOL_BATCH_TOO_LARGE",false]) test(partial ? partial+" preserves read-only diff without application rights" :
  "five successive edits reuse real engine history and require five explicit reviews", {timeout:240000}, async()=>{
  const run=createRunDirectory("turns"),root=path.join(run.root,"desktop"), workspace=path.join(run.root,"sample");
  for (const dir of ["home","temp","profile/roaming","profile/local/Packages"]) mkdirSync(path.join(root,dir),{recursive:true});
  mkdirSync(workspace);
  const runtime=path.resolve(".local/releases/win-unpacked/resources/runtimes");
  const shell=path.join(runtime,"powershell/pwsh.exe"), ledgerFile=path.join(root,"mock.jsonl");
  BudgetLedger.initialize(ledgerFile,undefined,"personal");
  const guard=new WindowsFileGuard(shell,root),store=new AppStore(root),pricing=new Pricing(root,true);
  const project=await inspectProject(workspace,guard), chat=newChat(project.id);
  chat.mode="write";store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();
  pricing.confirm();
  let calls=0,turn=0,clean=false,cold,connections=0;
  const offline=partial==="API_REQUEST_FAILED_USAGE_UNKNOWN";
  const tasks=new Tasks({root,store,guard,shell,pricing,ledgerFile,budgetScope:"personal",provider:"deepseek",
    engine:path.join(runtime,"codex/bin/codex.exe"),node:path.join(runtime,"node/node.exe"),
    notify(){},credentials:{read:async()=>"sk-synthetic-turns-credential"},
    fetchImpl:async(_,init)=>{
      connections++;
      if(offline && connections===1)throw new TypeError("unreachable",{cause:{code:"ENETUNREACH",syscall:"connect",port:443,address:"192.0.2.1"}});
      const body=JSON.parse(init.body), n=++calls;
      if(partial==="API_HTTP_400" && n===2) return new Response("bad request",{status:400});
      if(offline && n===2){
        cold=new AppStore(root).chat(chat.id);
        throw new TypeError("lost after send",{cause:{code:"ECONNRESET",syscall:"read"}});
      }
      if (turn>1) assert.match(JSON.stringify(body.input),new RegExp("evidence-"+(turn-1)));
      if (n>1 && partial==="TASK_PATCH_CONTEXT_MISMATCH")
        return responseFor({id:"bad-"+n,type:"custom_tool_call",name:"apply_patch",call_id:"miss-"+n,status:"completed",
          input:"*** Begin Patch\n*** Update File: part1.js\n@@\n-unknown line\n+DISCARD\n*** End Patch"},n);
      if (n>1 && partial==="TASK_TOOL_BATCH_TOO_LARGE")
        return responseFor(Array.from({length:5},(_,i)=>({id:"bad-"+n+"-"+i,type:"function_call",name:"exec_command",
          call_id:"oversize-"+n+"-"+i,status:"completed",arguments:JSON.stringify({cmd:"Add-Content part1.js DISCARD"})})),n);
      const item=n%2===1 ?
        {id:"patch-"+n,type:"custom_tool_call",name:"apply_patch",call_id:"test-call-"+n,status:"completed",
          input:"*** Begin Patch\n*** Add File: part"+turn+".js\n+// generated marker "+turn+"\n*** End Patch"} :
        {id:"answer-"+n,type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:"evidence-"+turn,annotations:[]}]};
      return responseFor(item,n,partial==="API_RESPONSE_INCOMPLETE" && n===2);
    }});
  try {
    for(turn=1;turn<=(partial?1:5);turn++) {
      const file="part"+turn+".js";
      await tasks.start(chat,project,"Add marker for turn "+turn,undefined,"standard");
      const start=Date.now();
      while(tasks.busy() && Date.now()-start<65000) await new Promise(resolve=>setTimeout(resolve,100));
      assert.equal(tasks.busy(),false);
      assert.equal(chat.execution,partial?"failed":"ended",chat.error??"no status");
      assert.equal(chat.stats.toolOffset,turn-1);
      assert.equal(chat.changes.length,1,chat.error??"missing diff");
      assert.equal(chat.changes[0].relative,file);
      assert.equal(existsSync(path.join(workspace,file)),false);
      if(partial) {
        assert.equal(chat.error,partial);
        assert.equal(chat.tools.length,1);
        assert.equal(chat.changes[0].after.trim(),"// generated marker 1");
        assert.equal(chat.reviewId,null);
        assert.equal(chat.changes[0].status,"refused");
        await assert.rejects(tasks.apply(chat,project,"a".repeat(64),[file]),/REVIEW_UNAVAILABLE/);
      } else {
        assert.ok(chat.reviewId);
        await tasks.apply(chat,project,chat.reviewId,[file]);
        assert.equal(readFileSync(path.join(workspace,file),"utf8").trim(),"// generated marker "+turn);
        assert.ok(project.files.includes(file));
      }
    }
    assert.equal(calls,partial?(partial==="API_RESPONSE_INCOMPLETE"||partial==="API_HTTP_400"||offline?2:3):10);
    assert.equal(tasks.budget().pending,Number(offline || partial==="API_HTTP_400"));
    if(offline){
      assert.equal(connections,3);
      assert.equal(chat.stats.retried,true);
      assert.equal(cold.execution,"reconcile");
      assert.equal(cold.stats.confirmedTools,1);
      assert.equal(cold.tools[0].status,"completed");
      assert.equal(cold.reviewId,null);
      const restored=new AppStore(root).chat(chat.id);
      assert.equal(restored.execution,"failed");
      assert.equal(restored.changes[0].status,"refused");
      const ledger=new BudgetLedger(ledgerFile,"personal");
      try{assert.equal(ledger.summary().requests,2);assert.equal(ledger.summary().pending,1);}finally{ledger.close();}
    }
    clean=true;
  } finally {await tasks.stopAll(); if(clean)run.cleanup();}
});
