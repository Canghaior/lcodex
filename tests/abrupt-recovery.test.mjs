import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync,readFileSync,writeFileSync,realpathSync,readdirSync,existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { BudgetLedger } from "../dist/validation/budget.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { readOwnedEngineExit,spawnOwnedEngine } from "../dist/validation/owned-engine.js";
import { WindowsFileGuard } from "../dist/validation/windows-file-guard.js";
import { Tasks } from "../dist/src/main/engine/tasks.js";
import { inspectTaskRecovery } from "../dist/src/main/engine/recovery.js";
import { recoveryDraft } from "../dist/src/shared/recovery-draft.js";
import { AppStore } from "../dist/src/main/storage/store.js";
import { Pricing } from "../dist/src/main/storage/pricing.js";
import { inspectProject,newChat } from "../dist/src/main/projects/projects.js";
import { responseFor } from "./plan-c-fixtures.mjs";

const fixture=dir=>({root:path.join(dir,"desktop"),workspace:path.join(dir,"sample"),ledgerFile:path.join(dir,"mock.jsonl")});
const runtime=path.resolve(".local/releases/win-unpacked/resources/runtimes");
const shell=path.join(runtime,"powershell/pwsh.exe");
const amendment="取消后续修改，保留原始文件，只核对当前差异。";
if(process.argv[2]==="--isolated-driver"){
  const afterAmendment=process.argv[4]==="--amendment";
  const dir=process.argv[3];
  assert.equal(path.dirname(dir),path.resolve(".local/runs"));
  assert.match(path.basename(dir),/^crash demo-[a-zA-Z0-9]{6}$/);
  assert.equal(realpathSync.native(dir),dir);
  assert.deepEqual(readdirSync(dir),[".lcodex-run.json"]);
  assert.equal(JSON.parse(readFileSync(path.join(dir,".lcodex-run.json"),"utf8")).kind,"generated-validation-run");
  const {root,workspace,ledgerFile}=fixture(dir);
  for(const name of ["home","temp","profile/roaming","profile/local/Packages"])mkdirSync(path.join(root,name),{recursive:true});
  mkdirSync(workspace);writeFileSync(path.join(workspace,"value.js"),"OLD\n",{flag:"wx"});
  BudgetLedger.initialize(ledgerFile,undefined,"personal");
  const guard=new WindowsFileGuard(shell,root),store=new AppStore(root),pricing=new Pricing(root,true);
  const project=await inspectProject(workspace,guard),chat=newChat(project.id);
  chat.mode="write";store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();pricing.confirm();
  let calls=0,owner;
  const tasks=new Tasks({root,store,guard,shell,pricing,ledgerFile,budgetScope:"personal",provider:"deepseek",
    spawnImpl:options=>(owner=spawnOwnedEngine(options)),
    engine:path.join(runtime,"codex/bin/codex.exe"),node:path.join(runtime,"node/node.exe"),
    notify(){},credentials:{read:async()=>"sk-"+"synthetic-exit-test"},
    fetchImpl:async()=>{
      if(afterAmendment && !calls)tasks.requestPause(chat);
      if(++calls===2){
        process.send({owner:owner.child.pid,engine:owner.trace()[0].enginePid});
        process.once("message",value=>{if(value==="interrupt")process.exit(77);});
        await delay(20000);
        throw Error("NO_TEST_INTERRUPT");
      }
      return responseFor({id:"one",call_id:"first",type:"custom_tool_call",name:"apply_patch",status:"completed",
        input:"*** Begin Patch\n*** Update File: value.js\n@@\n-OLD\n+NEW\n*** End Patch"},calls);
    }});
  await tasks.start(chat,project,"修改 value.js，然后运行测试",undefined,"standard");
  while(tasks.busy()){
    if(afterAmendment && chat.execution==="paused"){
      assert.equal(calls,1);
      tasks.continueSummary(chat,true,amendment);
      // Exit synchronously, before the checkpoint check or next model call.
      process.exit(78);
    }
    await delay(100);
  }
  throw Error("DID_NOT_REACH_INTERRUPTION");
}else test("coordinator exit after a real isolated patch retains evidence and never replays on load",{timeout:120000},async()=>{
  const run=createRunDirectory("crash demo"),{root,workspace,ledgerFile}=fixture(run.root);
  const driver=spawn(process.execPath,[fileURLToPath(import.meta.url),"--isolated-driver",run.root],
    {timeout:80000,windowsHide:true,stdio:["ignore","ignore","inherit","ipc"]});
  const closed=once(driver,"close");
  const pids=await Promise.race([once(driver,"message").then(([message])=>message),closed.then(()=>null)]);
  assert.ok(pids);
  const running=pid=>{
    assert.ok(Number.isSafeInteger(pid) && pid>0);
    try{process.kill(pid,0);return true;}catch(error){if(error.code==="ESRCH")return false;throw error;}
  };
  assert.ok(running(pids.owner)&&running(pids.engine));
  driver.send("interrupt");
  assert.equal((await closed)[0],77);
  // The outer Windows job may kill the supervisor before it can flush
  // result.json. Observe both processes independently in the test only.
  // This observation never releases a product lock or proves a valid turn.
  for(let i=0;i<150 && (running(pids.engine)||running(pids.owner));i++)await delay(100);
  assert.equal(running(pids.engine),false);
  assert.equal(running(pids.owner),false);
  const store=new AppStore(root),chat=store.chat(store.activeChatId);
  const task=JSON.parse(readFileSync(path.join(root,"tasks",chat.id,"task.json"),"utf8"));
  const owners=readdirSync(task.runRoot).filter(name=>/^owner-[a-f0-9-]{36}$/.test(name));
  assert.equal(owners.length,1);
  const control=path.join(task.runRoot,owners[0]);
  if(existsSync(path.join(control,"result.json")))assert.equal(readOwnedEngineExit(control)?.processesEnded,true);
  const journal=readFileSync(ledgerFile,"utf8");
  assert.equal(existsSync(ledgerFile+".lock"),true);
  assert.equal(chat.execution,"reconcile");
  assert.equal(chat.stats.confirmedTools,1);
  assert.equal(chat.tools[0].status,"completed");
  assert.equal(chat.reviewId,null);
  assert.equal(chat.verification,"unverified");
  assert.equal(readFileSync(path.join(task.taskDirectory,"workspace","value.js"),"utf8").trim(),"NEW");
  const report=inspectTaskRecovery(root,chat,store.projects[0]).report;
  assert.equal(report.nextAction,"keep-records");
  assert.ok(report.codes.includes("OUTCOME_MISSING"));
  assert.ok(report.codes.includes("PROCESS_END_UNPROVEN"));
  assert.equal(report.lock,"held");
  assert.equal(new AppStore(root).chat(chat.id).tools.length,1);
  assert.equal(readFileSync(path.join(workspace,"value.js"),"utf8").trim(),"OLD");
  assert.equal(readFileSync(ledgerFile,"utf8"),journal);
  assert.equal(existsSync(ledgerFile+".lock"),true);
  run.cleanup();
});

if(process.argv[2]!=="--isolated-driver")test("crash immediately after accepting a correction retains the new request and retires the outdated checklist",{timeout:110000},async()=>{
  const run=createRunDirectory("crash demo"),{root,workspace,ledgerFile}=fixture(run.root);
  const child=spawn(process.execPath,[fileURLToPath(import.meta.url),"--isolated-driver",run.root,"--amendment"],
    {timeout:80000,windowsHide:true,stdio:["ignore","ignore","inherit","ipc"]});
  assert.equal((await once(child,"close"))[0],78);
  const journal=readFileSync(ledgerFile,"utf8");
  for(let startup=0;startup<2;startup++){
    const store=new AppStore(root),chat=store.chat(store.activeChatId);
    assert.equal(chat.execution,"reconcile");
    assert.equal(chat.verification,"unverified");
    assert.equal(chat.stats.plan.revised,true);
    assert.equal(chat.stats.plan.results,undefined);
    assert.equal(chat.stats.confirmedTools,1);
    assert.equal(chat.tools.length,1);
    assert.equal(chat.reviewId,null);
    assert.deepEqual(chat.messages.filter(m=>m.role==="user").map(m=>m.text),["修改 value.js，然后运行测试",amendment]);
    const draft=recoveryDraft(chat);
    assert.match(draft,/修改 value\.js/);
    assert.equal(draft.split(amendment).length,2);
    const task=JSON.parse(readFileSync(path.join(root,"tasks",chat.id,"task.json"),"utf8"));
    const outcome=JSON.parse(readFileSync(path.join(task.runRoot,"outcome.json"),"utf8"));
    assert.equal(outcome.status,"paused");
    assert.equal(outcome.processesEnded,true);
    assert.equal(outcome.requests,1);
    assert.equal(existsSync(path.join(task.runRoot,"continuations")),false);
    assert.equal(readFileSync(path.join(task.taskDirectory,"workspace","value.js"),"utf8").trim(),"NEW");
    assert.equal(readFileSync(path.join(workspace,"value.js"),"utf8").trim(),"OLD");
    assert.equal(readFileSync(ledgerFile,"utf8"),journal);
    assert.equal(existsSync(ledgerFile+".lock"),true);
  }
  run.cleanup();
});
