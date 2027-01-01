import test from "node:test";
import assert from "node:assert/strict";
import {mkdirSync} from "node:fs";
import path from "node:path";
import {createRunDirectory} from "../dist/validation/run-directory.js";
import {WindowsFileGuard} from "../dist/validation/windows-file-guard.js";
import {BudgetLedger} from "../dist/validation/budget.js";
import {createMonitor} from "./endurance-monitor.mjs";
import {responseFor} from "./plan-c-fixtures.mjs";

test("four isolated checkpoint reads resume one Flash chat and share eight reservations", {timeout:160000},async()=>{
  const run=createRunDirectory("monitor mock"),root=path.join(run.root,"desktop"),projectPath=path.join(run.root,"sample");
  for(const dir of ["home","temp","profile/roaming","profile/local/Packages"])mkdirSync(path.join(root,dir),{recursive:true});
  mkdirSync(projectPath);
  const base=path.resolve(".local/releases/win-unpacked/resources/runtimes");
  const runtime={shell:path.join(base,"powershell/pwsh.exe"),node:path.join(base,"node/node.exe"),engine:path.join(base,"codex/bin/codex.exe")};
  const ledgerFile=path.join(root,"mock.jsonl"),guard=new WindowsFileGuard(runtime.shell,root);
  BudgetLedger.initialize(ledgerFile);
  let count=0,values;
  const fetchImpl=async(_,init)=>{
    const body=JSON.parse(init.body),id="c"+(++count);
    assert.equal(body.model,"deepseek-flash");
    assert.equal(body.reasoning.effort,"high");
    if(count%2)return responseFor({id,type:"function_call",name:"exec_command",call_id:id,status:"completed",
      arguments:JSON.stringify({cmd:"Get-Content -Raw status.js"})},count);
    assert.ok(body.input.findLast(i=>i.type==="function_call_output").output.includes(JSON.stringify(values)));
    return responseFor({id,type:"message",role:"assistant",status:"completed",content:[{type:"output_text",
      text:JSON.stringify(Object.values(values)),annotations:[]}]},count);
  };
  const observe=async data=>(await createMonitor({root,projectPath,guard,runtime,ledgerFile,credentials:{read:async()=>"sk-"+"synthetic-endurance"},fetchImpl}))(data);
  for(const turns of [1,21,41,61]){
    values={turns,requests:turns*4,recoveries:Math.floor(turns/6)};
    assert.equal((await observe(values)).flashRequests,count);
  }
  await assert.rejects(observe(values),/MONITOR_SEQUENCE/);
  assert.equal(count,8);
  run.cleanup();
});
