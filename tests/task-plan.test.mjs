import test from "node:test";
import assert from "node:assert/strict";
import {objectives} from "../dist/src/shared/task-plan.js";
import {taskPlan,targetProgress,planInstruction} from "../dist/src/main/engine/task-plan.js";
import {WorkEvidence} from "../dist/src/main/engine/work-evidence.js";

const text="保留配置和所有断言。\n1. 修复 src/model.ts\n2. 修复 src/card.tsx\n3. 验证行为";
const message=(id,text,role="user")=>({id,role,text});
const chat={id:"a",projectId:"p",mode:"write",provider:"deepseek",messages:[message("m",text)]};
const scope="p/physical/workspace";
const first=taskPlan(chat,scope);
const next={...chat,messages:[...chat.messages,message("a","PRIVATE_MODEL_OUTPUT","assistant"),message("follow","继续")]};

test("repair review respects optional work and stop instructions without mistaking a blanket exclusion for a choice",()=>{
  const eligible=note=>taskPlan({...chat,messages:[message("m","1. 运行测试\n2. 修复错误\n3. 运行测试\n"+note)]},scope).allowRecheck;
  assert.equal(eligible("不要改测试、文档或配置。"),true);
  for(const note of ["修复 a 或 b","不得重试","不要继续","禁止自动修复","若仍失败请报告","只运行一次","Do not retry","Never continue"])
    assert.equal(eligible(note),false,note);
});
test("bounded local decomposition ignores code, screenshot transcripts and arbitrary prose",()=>{
  assert.deepEqual(objectives(text),["修复 src/model.ts","修复 src/card.tsx","验证行为"]);
  assert.deepEqual(objectives("先复现故障，然后修复，最后验收"),["先复现故障","然后修复","最后验收"]);
  assert.equal(objectives("- fix UI\n  with CSS\n- test UI").length,2);
  for(const input of ["一个简单请求","one, two","1.0.2\n2.3.4","~~~\n"+text,text+"\n从截图提取的视觉参考",
    "- x\n- y",text+"a".repeat(3100),Array(14).fill("- task").join("\n")])assert.deepEqual(objectives(input),[]);
  assert.equal(first.prompt,text);
  assert.doesNotMatch(JSON.stringify(first.pointer),/修复|验证|配置/);
  assert.doesNotMatch(planInstruction(3,"edit",false,5),/src|model.ts|配置/);
  assert.match(planInstruction(3,"edit",false,1),/remaining slot/);
  assert.match(planInstruction(3,"edit",true,1),/outstanding/);
});
test("explicit followups carry only the original user requirements, bound to chat, scope and last turn",()=>{
  const continued=taskPlan(next,scope,first.pointer);
  assert.equal(continued.view.inherited,true);
  assert.match(continued.prompt,/保留配置和所有断言/);
  assert.doesNotMatch(continued.prompt,/PRIVATE_MODEL_OUTPUT/);
  const third={...next,messages:[...next.messages,message("third","继续开发")]};
  assert.equal(taskPlan(third,scope,continued.pointer).view.messageId,"m");
  assert.equal(taskPlan(third,scope,first.pointer),undefined);
  for(const changed of [{id:"b"},{projectId:"q"},{mode:"read"},{provider:"openai"},
    {messages:[message("m",text+" changed"),...next.messages.slice(1)]},
    {messages:[message("m",text,"assistant"),...next.messages.slice(1)]},
    {messages:[...next.messages,message("different","继续，但是取消之前要求")]},
    {messages:[...next.messages,message("new","新问题")]}])
    assert.equal(taskPlan({...next,...changed},scope,first.pointer),undefined);
  assert.equal(taskPlan(next,"different",first.pointer),undefined);
  assert.equal(taskPlan(next,scope,{}),undefined);
  assert.equal(taskPlan(next,scope),undefined);
});
test("phase tracks baseline, inspection, failed check after edit, repair, retest and invalidation",async()=>{
  const work=new WorkEvidence("test",async()=>"repaired",[],"initial");
  assert.equal(work.phase,"baseline");
  await work.record("test",false,"failed",1);
  assert.equal(work.phase,"inspect");
  await work.record("Get-Content src/model.ts",true,"text",0);
  assert.equal(work.phase,"edit");
  await work.record(undefined,true,"",null,true);
  assert.equal(work.phase,"verify");
  await work.record("test",false,"failed",1);
  assert.equal(work.phase,"repair");
  await work.record(undefined,true,"",null,true);
  await work.record("test",true,"passed",0);
  assert.equal(work.phase,"review");
  work.invalidateUnless("external");
  assert.equal(work.phase,"verify");
  assert.equal(work.claimCorrection("patch"),true);
  assert.equal(work.claimCorrection("patch"),false);
  assert.equal(work.claimCorrection("batch"),true);
});
test("per-item change counts disclose neither paths nor project content, including in large workspaces",()=>{
  const file=(relative,sha256="unchanged")=>({relative,sha256});
  const before=Array.from({length:1600},(_,i)=>file("src/f"+i+".ts"));
  before.push(file("p/src/model.ts"),file("p/src/card.tsx"),file("src/model.ts"),file("x/secret.ts"));
  const compare=targetProgress([...first.goals,"inspect x/secret.ts","only src/f1388.ts"],before,"p");
  const after=before.map(f=>f.relative==="p/src/card.tsx"?file(f.relative,"edited"):f);
  assert.match(compare(after),/#1 0\/1, #2 1\/1/);
  assert.doesNotMatch(compare(after),/#3|#4|#5|src|secret|edited/);
  assert.match(compare(before),/#2 0\/1/);
});
