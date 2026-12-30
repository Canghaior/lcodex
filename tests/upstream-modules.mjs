import {createHash} from "node:crypto";
import {readFileSync,realpathSync,statSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import path from "node:path";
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
export function sourceCase(name){
  check(Object.hasOwn(cases,name)||Object.hasOwn(crossFileCases,name),"MODULE_SOURCE");
  const multi=crossFileCases[name];
  const [expected,good,bad,checks]=cases[name]??[];
  const files=multi?.files??["index.d.ts","index.js","license","package.json","readme.md"];
  const hash=createHash("sha256");
  const target=Object.fromEntries(files.map(n=>{
    const source=path.resolve("node_modules",name,n);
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
export async function upstreamTrial({name,staged=false,root,projectPath,guard,runtime,pricing,credentials,ledgerFile,fetchImpl}){
  const {target,initial}=sourceCase(name);
  const changed=Object.keys(target).filter(n=>target[n]!==initial[n]);
  writeTree(projectPath,initial);
  const store=new AppStore(root),project=await inspectProject(projectPath,guard),chat=newChat(project.id,"deepseek");
  chat.mode="write";store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();
  const verify="node --test; exit $LASTEXITCODE";
  store.setVerificationCommand(project,verify,store.verificationSettings(project).revision);
  const read=async()=>Object.fromEntries((await guard.capture(projectPath)).files.map(file=>
    [file.relative,Buffer.from(file.base64,"base64").toString("utf8").replaceAll("\r\n","\n")]));
  check(same(await read(),initial),"MODULE_CAPTURE");
  const tasks=new Tasks({...runtime,root,store,guard,pricing,ledgerFile,scriptDirectory:runtime.guard,
    provider:"deepseek",budgetScope:"development",credentials,fetchImpl,notify(){}});
  try{
    const complex=changed.length===3;
    const strategy=complex?"1. 运行测试\n2. 分析陌生项目中失败的行为和对应实现，合并读取相关文件\n3. 第1、2项完成后修复全部问题，尽量合并为最小补丁\n4. 第3项完成后运行测试\n5. 继续修复剩余失败并复测，最后总结。\n":
      staged?"这是分阶段修复任务。先跑指定测试，再合并读取相关实现。第一次补丁只修复第一条失败的测试对应的问题，立即单独运行指定测试。若仍有失败，再根据新结果修复其余问题并复测。共八次模型请求，最后一次只总结。":
      "自行分析这个陌生项目，用指定测试重现现有问题，定位并最小化修复实现，再用相同命令验证。";
    await tasks.start(chat,project,strategy+"不要改测试、文档或配置，保留原格式。",undefined,"standard");
    while(tasks.busy())await new Promise(r=>setTimeout(r,200));
    const plan=chat.stats?.plan;
    const evidence={...(complex?{prerequisites:plan?.steps?.[2]?.after,checksByItem:[plan?.results?.[0],plan?.results?.[3]],
      correctedClaim:!!chat.stats?.recheckedFailure}:{}),...repairEvidence(chat.tools,verify),inspected:inspectedSources(chat.tools,verify,initial,changed)};
    console.log(JSON.stringify({name,local:!!fetchImpl,evidence,execution:chat.execution,error:chat.error,requests:chat.requestContext?.requestOrdinal}));
    check(chat.execution==="ended" && chat.baselineExit===1 && evidence.verified && chat.verification==="passed" && !tasks.budget().pending,"MODULE_CHECK_FAILED");
    check(evidence.inspected>=(complex?2:1),"MODULE_INSPECTION_MISSING");
    if(complex)check(plan?.steps?.length===5 && JSON.stringify(evidence.prerequisites)==="[1,2]" &&
      evidence.checksByItem.join(",")==="baseline,checked","MODULE_PLAN");
    if(staged)check(evidence.repair && evidence.edits>=2,"MODULE_AUTO_REPAIR_NOT_OBSERVED");
    check(same(await read(),initial)&&chat.changes.length===changed.length&&changed.every(n=>chat.changes.some(c=>
      c.status==="pending"&&c.relative===n&&c.after?.replaceAll("\r\n","\n")===target[n])),"MODULE_REVIEW");
    await tasks.apply(chat,project,chat.reviewId,changed);
    check(same(await read(),target)&&same(sourceCase(name).target,target),"MODULE_READBACK");
    console.log(JSON.stringify({name,verified:true,applied:changed.length}));
    return {...evidence,changed};
  }finally{await tasks.stopAll();}
}
