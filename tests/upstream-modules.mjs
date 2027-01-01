import {createHash} from "node:crypto";
import {readFileSync,realpathSync,statSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import path from "node:path";
import {BudgetLedger} from "../dist/validation/budget.js";
import {Tasks} from "../dist/src/main/engine/tasks.js";
import {AppStore} from "../dist/src/main/storage/store.js";
import {inspectProject,newChat} from "../dist/src/main/projects/projects.js";
import {writeTree} from "./dispatch-fixture.mjs";
import {crossFileCases} from "./cross-file-cases.mjs";
import {inspectedSources,repairEvidence} from "./repair-evidence.mjs";

const cases={
  ccount:["7b5c8dac1514966c6ad5ef18b84650775a338d08d83d77c18ae4acd9f475d3a6","  let count = 0","  let count = 1",
    'assert.equal(m.ccount("abc","x"),0);assert.equal(m.ccount("abab","ab"),2);'],
  "longest-streak":["045223c13b42df70d3024c73786045fcebbb153c5a3655df0840cea58132cbfc","  let max = 0","  let max = 1",
    'assert.equal(m.longestStreak("ab","z"),0);assert.equal(m.longestStreak("aabbccc","c"),3);'],
  "space-separated-tokens":["3f3ccaaa22388d0fd10221f6d6226ec03594465209204f912fceb19f659e4582","  return values.join(' ').trim()","  return values.join(',').trim()",
    'assert.equal(m.stringify(["a","b"]),"a b");assert.deepEqual(m.parse("a  b"),["a","b"]);']
};
const check=(v,code)=>{if(!v)throw Error(code);};
function lodashClosure(entries){
  const seen=new Set(["LICENSE","README.md","package.json"]);
  function visit(n){
    check(/^[A-Za-z_0-9]+$/.test(n) && seen.size<=163,"MODULE_NAME");
    const file=n+".js";
    if(seen.has(file))return;
    seen.add(file);
    const source=path.resolve("node_modules","lodash",file);
    check(realpathSync.native(source)===source && statSync(source).size<40960,"MODULE_PATH");
    for(const [,dep] of readFileSync(source,"utf8").matchAll(/require\(['"]\.\/([A-Za-z_\d]+)['"]\)/g))visit(dep);
  }
  entries.forEach(visit);
  check(seen.size===163,"MODULE_COUNT");
  return [...seen].sort();
}
export function sourceCase(name){
  check(Object.hasOwn(cases,name)||Object.hasOwn(crossFileCases,name),"MODULE_SOURCE");
  const multi=crossFileCases[name];
  const [expected,good,bad,checks]=cases[name]??[];
  const files=multi?.entries?lodashClosure(multi.entries):multi?.files??["index.d.ts","index.js","license","package.json","readme.md"];
  const hash=createHash("sha256");
  const target=Object.fromEntries(files.map(n=>{
    const source=path.resolve("node_modules",multi?.package??name,n);
    const max=name==="js-yaml" && n==="lib/loader.js"?51200:40960;
    check(realpathSync.native(source)===source && statSync(source).size<max,"MODULE_PATH");
    const text=readFileSync(source,"utf8");
    hash.update(JSON.stringify([n,text]));
    return [n,text.replaceAll("\r\n","\n")];
  }));
  check(hash.digest("hex")===(multi?.hash??expected),"MODULE_DIGEST");
  if(multi){
    target["behavior.test.mjs"]=['import assert from "node:assert/strict";import test from "node:test";',...multi.tests,""].join("\n");
    // The engine writes a final LF on text updates. Establish the same LF
    // convention before injecting faults. Review still compares exact text
    // including all whitespace, and the package digest covers the raw bytes.
    for(const [file] of multi.faults)if(!target[file].endsWith("\n"))target[file]+="\n";
    const initial={...target};
    for(const [file,from,to] of multi.faults){
      check(target[file].split(from).length===2,"MODULE_FAULT");
      initial[file]=target[file].replace(from,to);
    }
    return {target,initial};
  }
  check(target["index.js"].split(good).length===2,"MODULE_DIGEST");
  target["behavior.test.mjs"]='import assert from "node:assert/strict";\nimport * as m from "./index.js";\n'+checks+'\n';
  return {target,initial:{...target,"index.js":target["index.js"].replace(good,bad)}};
}
export async function upstreamTrial({name,mockPersonal=false,staged=false,root,projectPath,guard,runtime,pricing,credentials,ledgerFile,fetchImpl}){
  if(mockPersonal)check(typeof fetchImpl==="function" && ledgerFile===path.join(root,"mock.jsonl"),"MOCK_ONLY");
  const {target,initial}=sourceCase(name);
  const changed=Object.keys(target).filter(n=>target[n]!==initial[n]);
  writeTree(projectPath,initial);
  let store=new AppStore(root),project=await inspectProject(projectPath,guard),chat=newChat(project.id,"deepseek");
  chat.mode="write";store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();
  const verify="node --test; exit $LASTEXITCODE";
  store.setVerificationCommand(project,verify,store.verificationSettings(project).revision);
  const read=async()=>Object.fromEntries((await guard.capture(projectPath)).files.map(file=>
    [file.relative,Buffer.from(file.base64,"base64").toString("utf8").replaceAll("\r\n","\n")]));
  check(same(await read(),initial),"MODULE_CAPTURE");
  const resume=name==="xmlbuilder";
  function meter(){
    const ledger=new BudgetLedger(ledgerFile,"development","CNY");
    try{
      const {requests,committedMicros,pending,overrun}=ledger.summary();
      check(!pending && !overrun && !ledger.amountUncapped() && ledger.limits().trialMicros<=1000000 &&
        ledger.limits().requestsPerTrial<=8,"MODULE_BUDGET");
      return {identity:ledger.identity(),requests,committedMicros};
    }finally{ledger.close();}
  }
  const developmentStart=resume?meter():undefined;
  const createTasks=(reserveFollowup=false)=>new Tasks({...runtime,root,store,guard,pricing,ledgerFile,scriptDirectory:runtime.guard,developmentStart,reserveFollowup,
    provider:"deepseek",budgetScope:mockPersonal?"personal":"development",credentials,fetchImpl,notify(){}});
  let tasks=createTasks(resume);
  async function reload(review){
    const id=chat.id,previous=chat.reviewId,usage=meter();
    await tasks.stopAll();
    tasks.suspendReviews();
    store=new AppStore(root);
    chat=store.chat(id);
    project=store.projects.find(p=>p.id===chat.projectId);
    check(project.path===projectPath && chat.reviewId===previous,"MODULE_RELOAD");
    tasks=createTasks();
    if(review)await tasks.reopenReview(chat,project);
    check(chat.execution==="ended" && chat.verification==="passed" && same(usage,meter()),"MODULE_RELOAD");
  }
  try{
    const complex=changed.length===3;
    const strategy=complex?"1. 运行测试\n2. 分析陌生项目中失败的行为和对应实现，合并读取相关文件\n3. 第1、2项完成后修复全部问题，尽量合并为最小补丁\n4. 第3项完成后运行测试\n5. 继续修复剩余失败并复测，最后总结。\n":
      staged?"这是分阶段修复任务。先跑指定测试，再合并读取相关实现。第一次补丁只修复第一条失败的测试对应的问题，立即单独运行指定测试。若仍有失败，再根据新结果修复其余问题并复测。共八次模型请求，最后一次只总结。":
      "自行分析这个陌生项目，用指定测试重现现有问题，定位并最小化修复实现，再用相同命令验证。";
    const pace=resume?"第一阶段最多六次请求，最后两次必须留给复测和总结。先运行测试。按失败行为定位实现，优先用 Select-String 和少量上下文合并查看相关分支，避免长文件输出截断。第4次请求前完成定位，第4次请求最晚提交一个合并补丁。\n":"";
    await tasks.start(chat,project,pace+strategy+"不要改测试、文档或配置，保留原格式。",undefined,"standard");
    while(tasks.busy())await new Promise(r=>setTimeout(r,200));
    const plan=chat.stats?.plan;
    const evidence={...(complex?{prerequisites:plan?.steps?.[2]?.after,checksByItem:[plan?.results?.[0],plan?.results?.[3]],
      correctedClaim:!!chat.stats?.recheckedFailure,reviews:plan?.repair?.rechecks??0,failedVersions:plan?.repair?.versions??0}:{}),...repairEvidence(chat.tools,verify),inspected:inspectedSources(chat.tools,verify,initial,changed)};
    console.log(JSON.stringify({name,local:!!fetchImpl,evidence,execution:chat.execution,error:chat.error,requests:chat.requestContext?.requestOrdinal}));
    check(chat.execution==="ended" && chat.baselineExit===1 && evidence.verified && chat.verification==="passed" && !tasks.budget().pending,"MODULE_CHECK_FAILED");
    if(complex){
      const baseline=chat.tools.find(t=>t.title===verify)?.output??"";
      check(/^(?:ℹ |# )tests 4\s*$/m.test(baseline) && /^(?:ℹ |# )fail 3\s*$/m.test(baseline),"MODULE_BASELINE_COVERAGE");
    }
    check(evidence.inspected>=(complex?2:1),"MODULE_INSPECTION_MISSING");
    if(complex)check(plan?.steps?.length===5 && JSON.stringify(evidence.prerequisites)==="[1,2]" &&
      evidence.checksByItem.join(",")==="baseline,checked","MODULE_PLAN");
    if(staged)check(evidence.repair && evidence.edits>=2,"MODULE_AUTO_REPAIR_NOT_OBSERVED");
    if(resume)await reload(true);
    check(same(await read(),initial)&&chat.changes.length===changed.length&&changed.every(n=>chat.changes.some(c=>
      c.status==="pending"&&c.relative===n&&c.after?.replaceAll("\r\n","\n")===target[n])),"MODULE_REVIEW");
    await tasks.apply(chat,project,chat.reviewId,changed);
    check(same(await read(),target)&&same(sourceCase(name).target,target),"MODULE_READBACK");
    console.log(JSON.stringify({name,verified:true,applied:changed.length}));
    if(resume){
      await reload(false);
      check(meter().requests-developmentStart.requests<=6,"MODULE_NO_FOLLOWUP_HEADROOM");
      const start=chat.tools.length;
      await tasks.start(chat,project,"1. 核对上轮应用的 "+changed.join("、")+"，保留现状，不再修改。\n2. 运行测试\n只执行一次指定验证命令，不执行其他工具，结合已有记录简短说明结果。",undefined,"standard");
      while(tasks.busy())await new Promise(r=>setTimeout(r,200));
      const stats=chat.stats?.plan, tools=chat.tools.slice(start);
      const usage=meter(),calls=usage.requests-developmentStart.requests,cost=usage.committedMicros-developmentStart.committedMicros;
      console.log(JSON.stringify({name,reloaded:true,calls,cost,execution:chat.execution,verification:chat.verification,
        matched:stats?.projectRecall?.matched,tools:tools.length,error:chat.error}));
      check(chat.execution==="ended" && chat.verification==="passed" && chat.baselineExit===0 &&
        same(stats?.projectRecall?.matched,[1]) && !chat.changes.length && tools.length===1 &&
        tools[0].title===verify && tools[0].exitCode===0 && calls<=8 && cost<=1000000 && same(await read(),target),"MODULE_FOLLOWUP");
    }
    return {...evidence,changed};
  }finally{await tasks.stopAll();tasks.suspendReviews();}
}
