import {createHash} from "node:crypto";
import {readFileSync,realpathSync,statSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import path from "node:path";
import {Tasks} from "../dist/src/main/engine/tasks.js";
import {AppStore} from "../dist/src/main/storage/store.js";
import {inspectProject,newChat} from "../dist/src/main/projects/projects.js";
import {writeTree} from "./dispatch-fixture.mjs";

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
  check(Object.hasOwn(cases,name),"MODULE_SOURCE");
  const [expected,good,bad,checks]=cases[name];
  const hash=createHash("sha256");
  const target=Object.fromEntries(["index.d.ts","index.js","license","package.json","readme.md"].map(n=>{
    const source=path.resolve("node_modules",name,n);
    check(realpathSync.native(source)===source && statSync(source).size<32768,"MODULE_PATH");
    const text=readFileSync(source,"utf8");
    hash.update(JSON.stringify([n,text]));
    return [n,text.replaceAll("\r\n","\n")];
  }));
  check(hash.digest("hex")===expected && target["index.js"].split(good).length===2,"MODULE_DIGEST");
  target["behavior.test.mjs"]='import assert from "node:assert/strict";\nimport * as m from "./index.js";\n'+checks+'\n';
  return {target,initial:{...target,"index.js":target["index.js"].replace(good,bad)}};
}
export async function upstreamTrial({name,root,projectPath,guard,runtime,pricing,credentials,ledgerFile}){
  const {target,initial}=sourceCase(name);
  writeTree(projectPath,initial);
  const store=new AppStore(root),project=await inspectProject(projectPath,guard),chat=newChat(project.id,"deepseek");
  chat.mode="write";store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();
  const verify="node --test; exit $LASTEXITCODE";
  store.setVerificationCommand(project,verify,store.verificationSettings(project).revision);
  const read=async()=>Object.fromEntries((await guard.capture(projectPath)).files.map(file=>
    [file.relative,Buffer.from(file.base64,"base64").toString("utf8").replaceAll("\r\n","\n")]));
  check(same(await read(),initial),"MODULE_CAPTURE");
  const tasks=new Tasks({...runtime,root,store,guard,pricing,ledgerFile,scriptDirectory:runtime.guard,
    provider:"deepseek",budgetScope:"development",credentials,notify(){}});
  try{
    await tasks.start(chat,project,"自行分析这个陌生项目，用指定测试重现现有问题，定位并最小化修复实现，再用相同命令验证。不要改测试、文档或配置，保留原格式。",undefined,"standard");
    while(tasks.busy())await new Promise(r=>setTimeout(r,200));
    const checks=chat.tools.filter(t=>t.title===verify).map(t=>t.exitCode);
    console.log(JSON.stringify({name,checks,execution:chat.execution,error:chat.error,requests:chat.requestContext?.requestOrdinal}));
    check(chat.execution==="ended" && chat.baselineExit===1 && checks.at(-1)===0 && chat.verification==="passed" && !tasks.budget().pending,"MODULE_CHECK_FAILED");
    const change=chat.changes[0];
    check(same(await read(),initial)&&chat.changes.length===1&&change.status==="pending"&&change.relative==="index.js"&&
      change.after?.replaceAll("\r\n","\n")===target["index.js"],"MODULE_REVIEW");
    await tasks.apply(chat,project,chat.reviewId,["index.js"]);
    check(same(await read(),target)&&same(sourceCase(name).target,target),"MODULE_READBACK");
    console.log(JSON.stringify({name,verified:true,applied:1}));
  }finally{await tasks.stopAll();}
}
