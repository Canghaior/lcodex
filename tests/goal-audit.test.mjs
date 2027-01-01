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
import { objectives, outstanding, prerequisiteGaps } from "../dist/src/shared/task-plan.js";
import { claimsCompletion, goalAudit, planSteps, priorGoalEvidence } from "../dist/src/main/engine/task-plan.js";

test("the next set changes as protected files, predecessors and missing edits are resolved",()=>{
  const goals=["修改 a.js","修改 b.js","第1、2项完成后修复 c.js","保留 keep.js","运行测试"];
  const tree=names=>["a","b","c","keep"].map(n=>({relative:n+".js",sha256:names.includes(n)?"new":"old"}));
  const audit=goalAudit(goals,tree([]));
  assert.deepEqual(audit(tree(["keep"]),false).next,[4]);
  assert.deepEqual(audit(tree([]),false).next,[1,2]);
  assert.deepEqual(audit(tree(["a"]),false).next,[2]);
  assert.deepEqual(audit(tree(["a","b"]),false).next,[3]);
  assert.deepEqual(audit(tree(["a","b","c"]),true).next,[]);
});
test("join independent prerequisites, retain failed baseline separately from the final check",()=>{
  const list=["运行测试","分析项目","第1、2项完成后修复 a.js","第3项完成后运行测试","After steps 2 and 4, verify"];
  const {steps,instruction}=planSteps(list);
  assert.deepEqual(steps.map(s=>s.after),[undefined,undefined,[1,2],3,[2,4]]);
  assert.match(instruction,/#3 after #1 and #2/);
  assert.deepEqual(prerequisiteGaps(steps,["unchecked","unknown","changed","checked","checked"]),[[],[],[1,2],[1,2],[1,2]]);
  const audit=goalAudit(list,[{relative:"a.js",sha256:"a"}]);
  const after=[{relative:"a.js",sha256:"b"}];
  assert.equal(audit(after,true).results[0],"unchecked");
  assert.deepEqual(audit(after,true,true).results,["baseline","unknown","changed","checked","checked"]);
  for(const text of ["第1、3项完成后修复","第1、1项完成后修复","After steps 1 and 4, edit"])
    assert.equal(planSteps(["运行测试","分析项目",text]).steps[2].after,undefined);
  assert.deepEqual(planSteps(["分析项目","修复","第1项和第2项均完成后运行测试"]).steps[2].after,[1,2]);
});
const prompt="修复 price.js，更新 banner.js，保留 theme.css，最后运行测试";
test("inline lists and explicit prerequisites guide work without injecting user strings",()=>{
  const list=objectives("1. 修改a.js；2. 第1项完成后再更新b.js；3. 不要修改theme.css；4. 第2项完成后运行测试");
  assert.equal(list.length,4);
  const {steps,instruction}=planSteps(list);
  assert.deepEqual(steps,[{kind:"edit"},{kind:"edit",after:1},{kind:"protect"},{kind:"verify",after:2}]);
  assert.match(instruction,/#2 after #1, #4 after #2/);
  assert.doesNotMatch(instruction,/a\.js|b\.js|css|修改/);
  const before=["a.js","b.js","theme.css"].map(relative=>({relative,sha256:"a"}));
  const after=before.map(file=>file.relative==="b.js"?{...file,sha256:"b"}:file);
  const {results,guidance}=goalAudit(list,before)(after,true);
  assert.match(guidance,/unresolved prerequisites first: #2 after #1/);
  assert.deepEqual(results,["missing","changed","preserved","checked"]);
  assert.equal(outstanding({results}),1);
  assert.equal(outstanding({results,revised:true}),0);
  assert.equal(outstanding({results:["drift","retained","checked"]}),1);
  assert.equal(planSteps(["第2项通过后删除a.js","第2项完成后更新b.js"]).steps.some(s=>s.after),false);
  assert.deepEqual(objectives("1) Update “1. old 2. new” 2) After step 1, run tests"),
    ["Update “1. old 2. new”","After step 1, run tests"]);
  assert.deepEqual(objectives("1. 修复a.js 3. 修改b.js"),[]);
  for(const text of ["1. 修改a.js\n3. 第1项完成后修改b.js","1. 修改a.js\n1. 修改b.js",
    "一、修改a.js\n三、修改b.js","- 修改a.js\n2. 检查b.js"])assert.deepEqual(objectives(text),[]);
  assert.deepEqual(objectives("一、修改a.js\n二、检查b.js"),["修改a.js","检查b.js"]);
  assert.deepEqual(objectives("1.0.0 2.0.0"),[]);
});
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

test("an external edit remains visible across repeated verified continuations",()=>{
  const file=version=>[{relative:"a.js",sha256:version.repeat(64)}];
  const goals=["修改a.js","运行测试"];
  let key="a".repeat(64);
  let checkpoint=goalAudit(goals,file("a"),undefined,false,"test",{key})(file("b"),true).checkpoint;
  for(const version of ["c","d","e"]){
    const priorKey=key;
    key=version.repeat(64);
    const audit=goalAudit(goals,file("f"),undefined,true,"test",{key,priorKey,checkpoint});
    assert.deepEqual(audit(file("f"),false).results,["drift","unchecked"]);
    const result=audit(file("f"),true);
    assert.match(result.continuity,/changed externally/);
    checkpoint=result.checkpoint;
    assert.ok(checkpoint);
    assert.doesNotMatch(JSON.stringify(checkpoint),/a\.js|f{64}/);
  }
  const stored={key:"9".repeat(64),priorKey:key,checkpoint};
  assert.equal(goalAudit(goals,[],undefined,true,"test",stored)([],false).results[0],"drift");
  assert.deepEqual(goalAudit(goals,file("b"),undefined,true,"test",stored)(file("b"),false).results,
    ["retained","unchecked"]);
});

test("a passing intermediate check cannot hide an unresolved prerequisite from a dependent edit",()=>{
  const base=["a.js","b.js"].map(relative=>({relative,sha256:"a"}));
  const goals=["分析a.js","第1项完成后运行测试","第2项通过后修改b.js"];
  const report=goalAudit(goals,base)(base,true,"passed");
  assert.deepEqual(report.results,["unknown","prechecked","missing"]);
  assert.match(report.guidance,/unresolved prerequisites first: #2 after #1, #3 after #1/);
  assert.equal(report.reviewOmission,false);
  assert.equal(outstanding({results:report.results,steps:planSteps(goals).steps}),2);
  assert.equal(outstanding({results:["unknown","checked","checked"],steps:[{}, {after:1},{after:1}]}),1);
  assert.equal(outstanding({results:["unknown","checked","checked"],steps:[{after:2},{after:3},{after:3}]}),0);
  const revised=["修改a.js",...goals.slice(1)];
  const changed=[{...base[0],sha256:"b"},base[1]];
  assert.ok(goalAudit(revised,base)(changed,true,false,true).reviewOmission);
});

test("one final pass cannot fill earlier checks, even on a read or a sealed snapshot",()=>{
  const goals=["分析项目","运行测试","修改 a.js","运行测试","第4项通过后修改 b.js","验证","新建 c.js","运行测试"];
  assert.match(planSteps(goals).instruction,/Intermediate checks #4, #6/);
  const tree=n=>["a","b","c"].slice(0,n===3?3:2).map((name,i)=>({relative:name+".js",sha256:i<n?"new":"old"}));
  const audit=goalAudit(goals,tree(0));
  const finalOnly=audit(tree(3),true,false,true);
  assert.deepEqual(finalOnly.results,["unknown","unchecked","changed","unobserved","changed","unobserved","changed","checked"]);
  assert.match(finalOnly.guidance,/Intermediate pass unconfirmed for #4, #6/);
  assert.equal(outstanding({results:finalOnly.results}),3);
  const staged=goalAudit(goals,tree(0));
  assert.deepEqual(staged(tree(0),false,true).next,[3]);
  assert.deepEqual(staged(tree(1),false,true).next,[4]);
  assert.equal(staged(tree(1),false,true,true).results[3],"unobserved");
  assert.equal(staged(tree(1),true,true).results[3],"unobserved");
  const first=staged(tree(1),true,true,true);
  assert.equal(first.results[3],"stage");
  assert.deepEqual(first.next,[5]);
  assert.equal(staged(tree(2),true,true,true).results[5],"stage");
  assert.deepEqual(staged(tree(3),false,true).results,["unknown","baseline","changed","stage","changed","stage","changed","unchecked"]);
  assert.equal(staged(tree(3),true,true).results[7],"checked");
  for(const target of ["修改 a.js","修改缺失.js","修改 b.js 和 a.js","修改页面"]){
    const uncertain=goalAudit(["修改 a.js","运行测试",target,"运行测试"],tree(0));
    const status=uncertain(tree(1),true,false,true);
    assert.equal(status.results[1],"unobserved");
    assert.equal(status.reviewOmission,false);
  }
});

test("a failed baseline is not a met pass condition, even when the final build is green",()=>{
  const before=[{relative:"a.js",sha256:"before"}],after=[{relative:"a.js",sha256:"after"}];
  for(const goals of [["运行测试","第1项通过后修改 a.js","运行测试"],["分析入口","运行测试","修改 a.js"]]){
    const audit=goalAudit(goals,before),index=goals.indexOf("运行测试");
    assert.equal(audit(after,true,true,true).results[index],"unchecked");
    assert.equal(audit(after,true,false,true).results[index],"unchecked");
    assert.equal(audit(after,true,"passed",true).results[index],"prechecked");
    assert.equal(audit(before,true,true,true).reviewOmission,false);
  }
});

test("multi-turn evidence is scoped, version checked and never grants a fresh verification",()=>{
  const file=(relative,version="a")=>({relative,sha256:version.repeat(64)});
  const before=[file("a.js"),file("b.js"),file("old.js")];
  const first=[file("a.js","b"),file("b.js"),file("new.js","c")];
  const goals=["修改a.js和b.js","新建new.js","删除old.js","运行测试"];
  const key="d".repeat(64);
  const checkpoint=goalAudit(goals,before,undefined,false,"test",{key})(first,true).checkpoint;
  assert.ok(checkpoint);
  assert.doesNotMatch(JSON.stringify(checkpoint),/\.js|修改/);
  const second={key:"e".repeat(64),priorKey:key,checkpoint};
  const audit=goalAudit(goals,first,undefined,true,"test",second);
  assert.deepEqual(audit(first,false).results,["partial","retained","retained","unchecked"]);
  const next=first.map(f=>f.relative==="b.js"?file("b.js","d"):f);
  const completed=audit(next,true);
  assert.deepEqual(completed.results,["changed","retained","retained","checked"]);
  const third={key:"f".repeat(64),priorKey:second.key,checkpoint:completed.checkpoint};
  assert.deepEqual(goalAudit(goals,next,undefined,true,"test",third)(next,false).results,
    ["retained","retained","retained","unchecked"]);
  const drift=[file("a.js","e"),...next.slice(1)];
  assert.equal(goalAudit(goals,drift,undefined,true,"test",third)(drift,true).results[0],"drift");
  for(const override of [{priorKey:key},{checkpoint:{...completed.checkpoint,binding:key}},{checkpoint:undefined}])
    assert.equal(goalAudit(goals,next,undefined,true,"test",{...third,...override})(next,true).results[0],"unknown");
  const chat={execution:"ended",verification:"passed",stats:{plan:{checkpoint}},changes:[{status:"applied"}]};
  assert.equal(priorGoalEvidence(chat),checkpoint);
  for(const override of [{verification:"unverified"},{execution:"failed"},{changes:[{status:"refused"}]},
    {changes:[{status:"applied",appliedHunks:{selected:1,total:2}}]},{stats:{plan:{checkpoint,revised:true}}}])
    assert.equal(priorGoalEvidence({...chat,...override}),undefined);
});

test("only an unqualified completion claim with an unambiguous missing edit is eligible for correction",()=>{
  const message=text=>({type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text}]});
  for(const text of ["全部完成。","所有任务均已完成！","All items completed."])assert.ok(claimsCompletion([message(text)]));
  for(const text of ["所有测试均已通过！","All tests passed."]){
    assert.equal(claimsCompletion([message(text)]),false);
    assert.equal(claimsCompletion([message(text)],true),true);
  }
  for(const text of ["测试通过？","部分测试通过","All tests passed except the second."])
    assert.equal(claimsCompletion([message(text)],true),false);
  for(const text of ["无法全部完成。","全部完成，但还有待核对的改动。","All tasks completed?","需要用户确认","第二项待处理"])
    assert.equal(claimsCompletion([message(text)]),false);
  assert.equal(claimsCompletion([message("全部完成"),message("我需要帮助")]),false);
  const a=[{relative:"a.js",sha256:"a"}];
  const audit=goals=>goalAudit(goals,a)(a,true).reviewOmission;
  assert.ok(audit(["修改a.js","运行测试"]));
  for(const goal of ["创建b.js","删除a.js","修改a.js和b.js","检查a.js"])assert.ok(!audit([goal,"运行测试"]));
  assert.ok(!audit(["修改a.js","保留a.js"]));
  assert.ok(!audit(["修改a.js","每轮只做一项"]));
  assert.ok(!audit(["更新a.js（可选）","运行测试"]));
  assert.equal(goalAudit(["修改a.js"],a)(a,false).reviewOmission,false);
});

for(const branch of ["ignored","repair","amend","resume","automatic","insists","pause","staged"])test("real isolated green check with missing second file, "+branch,{timeout:140000},async()=>{
  const retry=branch==="automatic" || branch==="insists";
  const staged=branch==="staged",missing=staged?"#3 missing":"#2 missing";
  const repair=staged || branch==="repair" || branch==="automatic",amend=branch==="amend";
  const run=createRunDirectory("goal audit"),root=path.join(run.root,"desktop"),workspace=path.join(run.root,"sample");
  for(const name of ["home","temp","profile/roaming","profile/local/Packages"])mkdirSync(path.join(root,name),{recursive:true});
  mkdirSync(workspace);
  for(const file of ["price.js","banner.js","theme.css"])writeFileSync(path.join(workspace,file),"OLD\n");
  const runtime=path.resolve(".local/releases/win-unpacked/resources/runtimes");
  const shell=path.join(runtime,"powershell/pwsh.exe"), ledgerFile=path.join(root,"mock.jsonl");
  // Synthetic personal profile only. No real model or development ledger.
  const trialMicros=branch==="ignored"?250_000:retry || branch==="pause"?3_000_000:1_000_000;
  BudgetLedger.initialize(ledgerFile,{totalMicros:10_000_000,trialMicros,requestsPerTrial:8},"personal");
  const guard=new WindowsFileGuard(shell,root),store=new AppStore(root),pricing=new Pricing(root,true);
  const project=await inspectProject(workspace,guard),chat=newChat(project.id);
  chat.mode="write";store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();pricing.confirm();
  // Intentionally incomplete coverage. The independent oracle checks both files.
  const check="if ((Get-Content -Raw price.js).Trim() -eq 'NEW') { exit 0 } else { exit 1 }";
  store.setVerificationCommand(project,check,store.verificationSettings(project).revision);
  let calls=0,clean=false,reopened,warning,final;
  const options={root,store,guard,shell,pricing,ledgerFile,budgetScope:"personal",provider:"deepseek",
    engine:path.join(runtime,"codex/bin/codex.exe"),node:path.join(runtime,"node/node.exe"),
    notify(){},credentials:{read:async()=>"sk-"+"synthetic-omission-fixture"},
    fetchImpl:async(_,init)=>{
      const n=++calls,body=JSON.parse(init.body),hint=body.input.at(-1).content;
      const tool={id:"i"+n,call_id:"c"+n,status:"completed"};
      if(branch==="resume" && n>=5){
        if(n===5){
          assert.match(hint,/Previously applied changes still present for #1/);
          assert.match(hint,/Recheck outstanding items #2/);
        }
        if(n===5 || n===7)return responseFor({...tool,type:"function_call",name:"exec_command",arguments:JSON.stringify({cmd:check})},n);
        if(n===6)return responseFor({...tool,type:"custom_tool_call",name:"apply_patch",
          input:"*** Begin Patch\n*** Update File: banner.js\n@@\n-OLD\n+NEW\n*** End Patch"},n);
        assert.equal(n,8);
        assert.doesNotMatch(hint,/#2 missing/);
      }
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
      if(n===4 && branch==="pause")tasks.requestPause(chat);
      if(n===5 && retry)assert.match(hint,/completion claim conflicts/);
      if(n===(retry?7:6))final=hint;
      if([1,3].includes(n) || repair && n===(retry?6:5))return responseFor({...tool,type:"function_call",name:"exec_command",arguments:JSON.stringify({cmd:check})},n);
      if(n===2 || n===(retry?5:4) && repair && hint.includes(missing)){
        return responseFor({...tool,type:"custom_tool_call",name:"apply_patch",input:"*** Begin Patch\n*** Update File: "+
          (n===2?"price.js":"banner.js")+"\n@@\n-OLD\n+NEW\n*** End Patch"},n);
      }
      return responseFor({id:"summary",type:"message",role:"assistant",status:"completed",
        content:[{type:"output_text",text:branch==="resume" && n===4?"Second item still open.":"All items completed.",annotations:[]}]},n);
    }};
  let tasks=new Tasks(options);
  try{
    // Exercise the compact form through the real gateway on the repair path.
    const request=staged?"修改 price.js，运行测试，修改 banner.js，保留 theme.css，最后运行测试":repair?prompt.replaceAll(" ",""):prompt;
    await tasks.start(chat,project,request,undefined,"standard");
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
    }else if(staged){
      assert.match(warning,/#3 missing/);
      assert.deepEqual(JSON.parse(reopened),["reconcile",3,"unverified",["changed","unobserved","missing","preserved","unchecked"],null]);
      assert.deepEqual(chat.stats.plan.results,["changed","stage","changed","preserved","checked"]);
    }else{
      assert.match(warning,/#2 missing/);
      assert.deepEqual(JSON.parse(reopened),["reconcile",3,"unverified",["changed","missing","preserved","unchecked"],null]);
      assert.deepEqual(chat.stats.plan.results,["changed",repair?"changed":"missing","preserved","checked"]);
    }
    assert.equal(calls,(repair?6:4)+Number(retry));
    assert.equal(!!chat.stats.recheckedOmission,retry);
    assert.equal(chat.tools.length,repair?5:3);
    assert.equal(chat.messages.filter(m=>m.role==="assistant" && m.text==="All items completed.").length,branch==="resume"?0:1);
    if(repair)assert.doesNotMatch(final,/missing|conflict/);
    assert.equal(chat.changes.length,repair?2:1);
    assert.equal(readFileSync(path.join(workspace,"price.js"),"utf8"),"OLD\n");
    if(repair){
      await tasks.apply(chat,project,chat.reviewId,["price.js","banner.js"]);
      for(const file of ["price.js","banner.js"])assert.equal(readFileSync(path.join(workspace,file),"utf8").trim(),"NEW");
    }else if(branch==="resume"){
      await tasks.apply(chat,project,chat.reviewId,["price.js"]);
      assert.ok(chat.stats.plan.checkpoint);
      assert.ok(!readFileSync(path.join(root,"workspace.json"),"utf8").includes('"checkpoint"'));
      const cold=new AppStore(root),reloaded=cold.chat(chat.id),target=cold.projects[0];
      assert.ok(reloaded.stats.plan.checkpoint);
      assert.equal(cold.state({}).chats[0].stats.plan.checkpoint,undefined);
      tasks=new Tasks({...options,store:cold});
      await tasks.start(reloaded,target,"继续",undefined,"standard");
      while(tasks.busy() && Date.now()-start<115000)await new Promise(resolve=>setTimeout(resolve,100));
      assert.equal(reloaded.execution,"ended",reloaded.error??"resume");
      assert.equal(reloaded.stats.plan.rechecked,true);
      assert.deepEqual(reloaded.stats.plan.results,["retained","changed","preserved","checked"]);
      assert.deepEqual(reloaded.changes.map(c=>c.relative),["banner.js"]);
      assert.equal(calls,8);
      await tasks.apply(reloaded,target,reloaded.reviewId,["banner.js"]);
      for(const file of ["price.js","banner.js"])assert.equal(readFileSync(path.join(workspace,file),"utf8").trim(),"NEW");
    }else tasks.discard(chat,chat.reviewId);
    assert.equal(readFileSync(path.join(workspace,"theme.css"),"utf8"),"OLD\n");
    assert.equal(tasks.budget().pending,0);
    clean=true;
  }finally{await tasks.stopAll();if(clean)run.cleanup();}
});
