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

for(const partial of [true,false]) test(partial ? "incomplete response preserves read-only diff without application rights" :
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
  let calls=0,turn=0,clean=false;
  const tasks=new Tasks({root,store,guard,shell,pricing,ledgerFile,budgetScope:"personal",provider:"deepseek",
    engine:path.join(runtime,"codex/bin/codex.exe"),node:path.join(runtime,"node/node.exe"),
    notify(){},credentials:{read:async()=>"sk-synthetic-turns-credential"},
    fetchImpl:async(_,init)=>{
      const body=JSON.parse(init.body), n=++calls;
      if (turn>1) assert.match(JSON.stringify(body.input),new RegExp("evidence-"+(turn-1)));
      const item=n%2===1 ?
        {id:"patch-"+n,type:"custom_tool_call",name:"apply_patch",call_id:"test-call-"+n,status:"completed",
          input:"*** Begin Patch\n*** Add File: part"+turn+".js\n+// generated marker "+turn+"\n*** End Patch"} :
        {id:"answer-"+n,type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:"evidence-"+turn,annotations:[]}]};
      return responseFor(item,n,partial && n===2);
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
        assert.equal(chat.error,"API_RESPONSE_INCOMPLETE");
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
    assert.equal(calls,partial?2:10);
    assert.equal(tasks.budget().pending,0);
    clean=true;
  } finally {await tasks.stopAll(); if(clean)run.cleanup();}
});
