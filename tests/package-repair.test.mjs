// Mutate only isolated copies of pinned, dependency-free modules already
// present under this project's lockfile. No package scripts or downloads.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync,readFileSync,writeFileSync,realpathSync,existsSync } from "node:fs";
import path from "node:path";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { WindowsFileGuard } from "../dist/validation/windows-file-guard.js";
import { Tasks } from "../dist/src/main/engine/tasks.js";
import { AppStore } from "../dist/src/main/storage/store.js";
import { Pricing } from "../dist/src/main/storage/pricing.js";
import { BudgetLedger } from "../dist/validation/budget.js";
import { inspectProject,newChat } from "../dist/src/main/projects/projects.js";
import { responseFor } from "./plan-c-fixtures.mjs";

const cases=[
  ["ccount","cbba065a9f66c5909d49f740a64f12cfde03220303a845b2273d54af59e70af9","  let count = 0","  let count = 1",
    'assert.equal(m.ccount("abc","x"),0)','assert.equal(m.ccount("abab","ab"),2)'],
  ["longest-streak","41d5da657563b0bf09d2e5235349195276e9246e1239370d98416e27a85b989c","  let max = 0","  let max = 1",
    'assert.equal(m.longestStreak("ab","z"),0)','assert.equal(m.longestStreak("aabbccc","c"),3)'],
  ["space-separated-tokens","080bce26a6623cdb189d1cd62c6bdd27fe9984b40f19d81abe113a20dae3c379","  return values.join(' ').trim()","  return values.join(',').trim()",
    'assert.equal(m.stringify(["a","b"]),"a b")','assert.deepEqual(m.parse("a  b"),["a","b"])'],
];
const runtime=path.resolve(".local/releases/win-unpacked/resources/runtimes");
const verify="node --test; exit $LASTEXITCODE";
const headers='import assert from "node:assert/strict";\nimport * as m from "./index.js";\n';

for(const [name,digest,good,bad,first,second] of cases)test("pinned package, real tools, simulated Flash: "+name,{timeout:140000},async()=>{
  const run=createRunDirectory("package regression"),root=path.join(run.root,"desktop"),dir=path.join(run.root,"copy");
  const source=path.resolve("node_modules",name,"index.js");
  assert.equal(realpathSync.native(source),source);
  const original=readFileSync(source,"utf8");
  assert.equal(createHash("sha256").update(original).digest("hex"),digest);
  assert.equal(original.split(good).length,2);
  const broken=original.replace(good,bad);
  for(const part of ["home","temp","profile/roaming","profile/local/Packages"])mkdirSync(path.join(root,part),{recursive:true});
  mkdirSync(dir);
  const entry=path.join(dir,"index.js");
  writeFileSync(entry,broken);
  writeFileSync(path.join(dir,"package.json"),JSON.stringify({name,type:"module"}));
  writeFileSync(path.join(dir,"baseline.test.mjs"),headers+first+"\n");
  const shell=path.join(runtime,"powershell/pwsh.exe"),ledgerFile=path.join(root,"mock.jsonl");
  BudgetLedger.initialize(ledgerFile,undefined,"personal");
  const guard=new WindowsFileGuard(shell,root),store=new AppStore(root),pricing=new Pricing(root,true);
  const project=await inspectProject(dir,guard),chat=newChat(project.id);
  chat.mode="write";store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();
  store.setVerificationCommand(project,verify,store.verificationSettings(project).revision);
  pricing.confirm();
  const extra=headers+second+"\n";
  const addition="*** Add File: extra.test.mjs\n"+extra.trim().split("\n").map(line=>"+"+line).join("\n");
  const fix="*** Update File: index.js\n@@\n-"+bad+"\n+"+good;
  const cmd=cmd=>({type:"function_call",name:"exec_command",arguments:JSON.stringify({cmd})});
  const patch=content=>({type:"custom_tool_call",name:"apply_patch",input:"*** Begin Patch\n"+content+"\n*** End Patch"});
  const reject=patch("*** Add File: rejected.js\n+// discarded");
  const misplaced=patch("*** Add File: rejected.js\n+// discarded\n*** Update File: index.js\n@@\n-MISSING_NEIGHBOR_LINE\n+bad");
  const steps=[cmd(verify),cmd("Get-Content index.js"),reject,misplaced,patch(fix),cmd(verify),reject,patch(addition),cmd(verify),
    {type:"message",role:"assistant",content:[{type:"output_text",text:"Repaired and tested.",annotations:[]}]}];
  let n=0,passed=false;
  const tasks=new Tasks({root,store,guard,pricing,ledgerFile,budgetScope:"personal",provider:"deepseek",shell,
    engine:path.join(runtime,"codex/bin/codex.exe"),node:path.join(runtime,"node/node.exe"),
    notify(){},credentials:{read:async()=>"sk-synthetic-package-test"},fetchImpl:async(_,init)=>{
      if(n===0){
        n++;
        return responseFor(Array.from({length:5},(_,i)=>({...cmd("Get-Content should-not-run.js"),
          id:"b"+i,call_id:"batch"+i,status:"completed"})),n);
      }
      const item=steps[n-1];
      n++;
      assert.ok(item);
      assert.ok(!init.body.includes("rejected.js"));
      assert.ok(!init.body.includes("MISSING_NEIGHBOR_LINE"));
      assert.ok(!init.body.includes("should-not-run.js"));
      if(n===2)assert.ok(init.body.includes("too many tool calls"));
      if(n===6)assert.ok(init.body.includes("did not match the specified file"));
      if([5,9].includes(n))assert.ok(init.body.includes("previous generation reached"));
      const response=responseFor({...item,id:"i"+n,...(item.name?{call_id:"tool"+n}:{}),status:"completed"},n,item===reject);
      if(item!==reject)return response;
      return new Response((await response.text()).replace('"status":"incomplete"','"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}'),{headers:response.headers});
    }});
  try{
    await tasks.start(chat,project,"Repair the regression in index.js, verify, then add a new regression test and run the full checks.",undefined,"standard");
    while(tasks.busy())await new Promise(r=>setTimeout(r,150));
    assert.equal(chat.execution,"ended",chat.error??"SOAK_STATE");
    assert.equal(chat.verification,"passed");assert.equal(n,11);
    assert.equal(chat.stats.truncationAttempts,2);
    assert.equal(chat.stats.replannedBatch,true);
    assert.equal(chat.stats.replannedPatch,true);
    assert.deepEqual(chat.tools.filter(t=>t.title===verify).map(t=>t.exitCode),[1,0,0]);
    assert.deepEqual(chat.changes.map(c=>c.relative).sort(),["extra.test.mjs","index.js"]);
    assert.equal(readFileSync(entry,"utf8"),broken);
    assert.ok(!existsSync(path.join(dir,"extra.test.mjs")));
    await tasks.apply(chat,project,chat.reviewId,["index.js","extra.test.mjs"]);
    assert.equal(readFileSync(entry,"utf8").replaceAll("\r\n","\n"),original);
    assert.equal(readFileSync(path.join(dir,"extra.test.mjs"),"utf8").replaceAll("\r\n","\n"),extra);
    assert.equal(readFileSync(path.join(dir,"baseline.test.mjs"),"utf8"),headers+first+"\n");
    assert.equal(readFileSync(source,"utf8"),original);
    assert.ok(!existsSync(path.join(dir,"rejected.js")));
    assert.equal(tasks.budget().pending,0);passed=true;
  }finally{await tasks.stopAll();if(passed)run.cleanup();}
});
