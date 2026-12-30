import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync,readFileSync,writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { WindowsFileGuard } from "../dist/validation/windows-file-guard.js";
import { Tasks } from "../dist/src/main/engine/tasks.js";
import { AppStore } from "../dist/src/main/storage/store.js";
import { Pricing } from "../dist/src/main/storage/pricing.js";
import { BudgetLedger } from "../dist/validation/budget.js";
import { inspectProject,newChat } from "../dist/src/main/projects/projects.js";
import { responseFor } from "./plan-c-fixtures.mjs";
import { objectives } from "../dist/src/shared/task-plan.js";
import { goalAudit } from "../dist/src/main/engine/task-plan.js";

const prompt="修复 price.js，更新 banner.js，保留 theme.css，最后运行测试";
test("prose lists preserve quoted examples, code spans, constraints and filenames",()=>{
  assert.deepEqual(objectives(prompt),["修复 price.js","更新 banner.js","保留 theme.css","最后运行测试"]);
  assert.deepEqual(objectives("修改文案“新增，删除”并更新文档，同时运行测试"),["修改文案“新增，删除”","更新文档","同时运行测试"]);
  assert.deepEqual(objectives("Fix price.js and update banner.js, then run tests"),["Fix price.js","update banner.js","then run tests"]);
  assert.deepEqual(objectives("分析入口\n修复 \x60src/a.js\x60\n运行测试"),["分析入口","修复 \x60src/a.js\x60","运行测试"]);
  for(const text of ["不要修改 A.js 并删除 B.js","修改“保存，删除，保留","let x = 1; console.log(x)","请把".repeat(800)])assert.deepEqual(objectives(text),[]);
});
test("a green command cannot cover omitted edits, removal, wrong file or protection conflict",()=>{
  const file=(relative,sha256="original")=>({relative,sha256});
  const original=["a.js","b.js","theme.css","old.js"].map(s=>file(s));
  const goals=["修改 a.js 和 b.js","新建 new.js","删除 old.js","不要修改 theme.css","运行测试","检查导航"];
  const audit=goalAudit(goals,original);
  const partial=[file("a.js","changed"),file("b.js"),file("theme.css","changed"),file("old.js","changed")];
  const {guidance,results}=audit(partial,true);
  assert.deepEqual(results,["partial","missing","missing","conflict","checked","unknown"]);
  assert.match(guidance,/#1 partial, #2 missing, #3 missing, #4 conflict/);
  assert.doesNotMatch(guidance,/theme|\.js|导航/);
  const corrected=[file("a.js","changed"),file("b.js","changed"),file("theme.css"),file("new.js")];
  assert.deepEqual(audit(corrected,false).results,["changed","changed","changed","preserved","unchecked","unknown"]);
  assert.equal(goalAudit(goals,original,undefined,true)(original,true).results[0],"unknown");
});

test("passing one command cannot verify another command or a requested visual result",()=>{
  const audit=goalAudit(["运行测试","运行 npm run build","验证导航栏显示正确","run node --test","run tests"],[],undefined,false,"node --test");
  assert.deepEqual(audit([],true).results,["checked","unknown","unknown","checked","checked"]);
  assert.deepEqual(audit([],false).results,["unchecked","unknown","unknown","unchecked","unchecked"]);
});
test("compact Chinese directives keep action words separate from paths and expose silent omissions",()=>{
  const before=["src/a.js","src/b.js","路由.ts","样式.css","更新记录.ts","甲.js和乙.ts"]
    .map(relative=>({relative,sha256:"old"}));
  const after=before.map(f=>({...f,sha256:f.relative==="src/b.js"?"old":"new"}));
  const evaluate=text=>goalAudit(objectives(text),before)(after,true).results;
  assert.deepEqual(evaluate("请修改src/a.js，修复src/b.js，保留样式.css，最后运行测试"),
    ["changed","missing","conflict","checked"]);
  assert.deepEqual(evaluate("更新src/a.js和src/b.js，删除路由.ts中的日志，禁止修改样式.css"),
    ["partial","changed","conflict"]);
  assert.deepEqual(evaluate("更新更新记录.ts，保留“甲.js和乙.ts”，检查src/a.js"),
    ["changed","conflict","unknown"]);
  assert.deepEqual(evaluate("修改src/a.js和找不到.ts，保留src/b.js及找不到.ts，运行测试"),
    ["unknown","unknown","checked"]);
  const uncertain=goalAudit(["修改src/a.js和找不到.ts"],before)(after,true);
  assert.match(uncertain.guidance,/could not be matched for #1/);
  assert.doesNotMatch(uncertain.guidance,/1\/1|src|找不到/);
  const retained=goalAudit(["不要删除路由.ts","不要修改路由.ts"],before);
  assert.deepEqual(retained(after,true).results,["unknown","conflict"]);
  assert.deepEqual(retained(after.filter(f=>f.relative!=="路由.ts"),true).results,["conflict","conflict"]);
  const add=goalAudit(objectives("新建src/c.ts，新增入口.js，运行测试"),before);
  assert.deepEqual(add([...before,{relative:"src/c.ts",sha256:"new"},{relative:"入口.js",sha256:"new"}],true).results,
    ["changed","changed","checked"]);
  for(const token of ["../src/a.js","C:\\src\\a.js","https://example.org/src/a.js","other/src/a.js"])
    assert.deepEqual(evaluate("更新"+token+"，运行测试"),["unknown","checked"]);
});
test("subproject audit respects quoted paths, Unicode, removal within a file and ambiguous locations",()=>{
  const list=objectives('修改 “页面/导航 栏.tsx”，新建 项目.ts，删除 中文.js 中的日志，新增 src\\help.ts');
  const before=["页面/导航 栏.tsx","中文.js","a.js"].map(name=>({relative:"pkg/"+name,sha256:"a"}));
  const after=before.map(file=>({...file,sha256:"b"}));
  after.push({relative:"pkg/src/help.ts",sha256:"c"});
  assert.deepEqual(goalAudit(list,before,"pkg")(after,true).results,["changed","missing","changed","changed"]);
  for(const path of ["https://example.org/a.js","../a.js","C:\\a.js","./../a.js","other/a.js"])
    assert.deepEqual(goalAudit(["修改 "+path],before,"pkg")(after,true).results,["unknown"]);
});

for(const branch of ["ignored","repair","amend"])test("real isolated green check with missing second file, "+branch,{timeout:140000},async()=>{
  const repair=branch==="repair",amend=branch==="amend";
  const run=createRunDirectory("goal audit"),root=path.join(run.root,"desktop"),workspace=path.join(run.root,"sample");
  for(const name of ["home","temp","profile/roaming","profile/local/Packages"])mkdirSync(path.join(root,name),{recursive:true});
  mkdirSync(workspace);
  for(const file of ["price.js","banner.js","theme.css"])writeFileSync(path.join(workspace,file),"OLD\n");
  const runtime=path.resolve(".local/releases/win-unpacked/resources/runtimes");
  const shell=path.join(runtime,"powershell/pwsh.exe"), ledgerFile=path.join(root,"mock.jsonl");
  BudgetLedger.initialize(ledgerFile,undefined,"personal");
  const guard=new WindowsFileGuard(shell,root),store=new AppStore(root),pricing=new Pricing(root,true);
  const project=await inspectProject(workspace,guard),chat=newChat(project.id);
  chat.mode="write";store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();pricing.confirm();
  // Intentionally incomplete coverage. The independent oracle checks both files.
  const check="if ((Get-Content -Raw price.js).Trim() -eq 'NEW') { exit 0 } else { exit 1 }";
  store.setVerificationCommand(project,check,store.verificationSettings(project).revision);
  let calls=0,clean=false,reopened,warning,final;
  const tasks=new Tasks({root,store,guard,shell,pricing,ledgerFile,budgetScope:"personal",provider:"deepseek",
    engine:path.join(runtime,"codex/bin/codex.exe"),node:path.join(runtime,"node/node.exe"),
    notify(){},credentials:{read:async()=>"sk-"+"synthetic-omission-fixture"},
    fetchImpl:async(_,init)=>{
      const n=++calls,body=JSON.parse(init.body),hint=body.input.at(-1).content;
      const tool={id:"i"+n,call_id:"c"+n,status:"completed"};
      if(amend && n===3)tasks.requestPause(chat);
      if(n===4 && amend){
        warning=hint;
        assert.match(JSON.stringify(body.input),/取消修改 banner/);
      }
      if(n===4 && !amend){
        warning=hint;
        // Read solely from the durable profile with another JS process while
        // the model has yet to respond. No access to live Tasks or fetch.
        const child=spawnSync(process.execPath,["--input-type=module","-e",
          'import {AppStore} from "./dist/src/main/storage/store.js";const s=new AppStore(process.argv[1]),c=s.chat(s.activeChatId);console.log(JSON.stringify([c.execution,c.stats.confirmedTools,c.verification,c.stats.plan.results,c.reviewId]));',root],
          {encoding:"utf8",windowsHide:true,timeout:10000});
        if(child.status===0)reopened=child.stdout.trim();
      }
      if(n===6)final=hint;
      if([1,3,5].includes(n))return responseFor({...tool,type:"function_call",name:"exec_command",arguments:JSON.stringify({cmd:check})},n);
      if(n===2 || n===4 && repair && hint.includes("#2 missing")){
        return responseFor({...tool,type:"custom_tool_call",name:"apply_patch",input:"*** Begin Patch\n*** Update File: "+
          (n===2?"price.js":"banner.js")+"\n@@\n-OLD\n+NEW\n*** End Patch"},n);
      }
      return responseFor({id:"summary",type:"message",role:"assistant",status:"completed",
        content:[{type:"output_text",text:"All items completed.",annotations:[]}]},n);
    }});
  try{
    // Exercise the compact form through the real gateway on the repair path.
    await tasks.start(chat,project,repair?prompt.replaceAll(" ",""):prompt,undefined,"standard");
    const start=Date.now();
    while(tasks.busy() && Date.now()-start<115000){
      if(amend && chat.execution==="paused"){
        const previous=structuredClone(chat);
        const correction="取消修改 banner.js，保持原样。只总结现有工作。";
        assert.throws(()=>tasks.continueSummary(chat,true,"sk-"+"synthetic-omission-fixture"),/API_SENSITIVE_INPUT_REFUSED/);
        assert.deepEqual(chat,previous);
        store.save=()=>{throw Error("SIMULATED_STORAGE_FULL");};
        try{
          assert.throws(()=>tasks.continueSummary(chat,true,correction),/SIMULATED_STORAGE_FULL/);
        }finally{delete store.save;}
        assert.deepEqual(chat,previous);
        assert.equal(calls,3);
        tasks.continueSummary(chat,true,correction);
        assert.throws(()=>tasks.continueSummary(chat,true,correction),/TASK_ALREADY_RUNNING/);
        assert.equal(chat.messages.filter(m=>m.text===correction).length,1);
      }
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.equal(chat.execution,"ended",chat.error??"not ended");
    assert.equal(chat.verification,"passed");
    if(amend){
      assert.equal(chat.messages.filter(m=>m.role==="user").length,2);
      assert.equal(chat.stats.plan.revised,true);
      assert.equal(chat.stats.plan.results,undefined);
      assert.doesNotMatch(warning,/Task checklist|#2 missing/);
      assert.equal(chat.tools.length,3);
    }else{
      assert.match(warning,/#2 missing/);
      assert.deepEqual(JSON.parse(reopened),["reconcile",3,"unverified",["changed","missing","preserved","unchecked"],null]);
      assert.deepEqual(chat.stats.plan.results,["changed",repair?"changed":"missing","preserved","checked"]);
    }
    assert.equal(calls,repair?6:4);
    if(repair)assert.doesNotMatch(final,/missing|conflict/);
    assert.equal(chat.changes.length,repair?2:1);
    assert.equal(readFileSync(path.join(workspace,"price.js"),"utf8"),"OLD\n");
    if(repair){
      await tasks.apply(chat,project,chat.reviewId,["price.js","banner.js"]);
      for(const file of ["price.js","banner.js"])assert.equal(readFileSync(path.join(workspace,file),"utf8").trim(),"NEW");
    }else tasks.discard(chat,chat.reviewId);
    assert.equal(readFileSync(path.join(workspace,"theme.css"),"utf8"),"OLD\n");
    assert.equal(tasks.budget().pending,0);
    clean=true;
  }finally{await tasks.stopAll();if(clean)run.cleanup();}
});
