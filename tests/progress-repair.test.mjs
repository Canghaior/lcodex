import {test} from "node:test";
import assert from "node:assert/strict";
import { checkInputs, WorkEvidence } from "../dist/src/main/engine/work-evidence.js";
import { projectIndex,sourceEntries } from "../dist/src/main/engine/project-index.js";

const nodeCheck="node --test; exit $LASTEXITCODE";
const report=(ms,fail=2)=>[
  "✖ PRIVATE_ASSERTION ("+ms+"ms)","ℹ tests 2","ℹ pass "+(2-fail),"ℹ fail "+fail,
  "ℹ cancelled 0","ℹ skipped 0","ℹ todo 0","ℹ duration_ms "+ms
].join("\n");
test("a rewritten test or manifest disallows a second challenge",()=>{
  const file=(relative,sha256)=>({relative,sha256});
  for(const path of ["src/a.test.ts","test/b.js","pkg/__tests__/x.js","pkg/package.json","spec/x.js"]){
    assert.notEqual(checkInputs([file(path,"a")]),checkInputs([file(path,"b")]));
  }
  assert.equal(checkInputs([file("a.js","a")]),checkInputs([file("a.js","b")]));
});
test("an extra review needs strict progress, unique code, constant suite size and a prior failure challenge",async()=>{
  const result=(failed,total=5)=>["tests "+total,"pass "+(total-failed),"fail "+failed,"cancelled 0","skipped 0","todo 0"].map(s=>"ℹ "+s).join("\n");
  for(const scenario of ["improves","same","revert","repeat","changed suite","fewer tests","omission","baseline"]){
    let rev="original";
    const e=new WorkEvidence(nodeCheck,async()=>rev,[],"original",()=>scenario!=="changed suite" || rev!=="v2");
    await e.record(nodeCheck,false,result(4),1);
    const apply=async(version,count,total)=>{
      rev=version;
      await e.record(undefined,true,"",null,true);
      await e.record(nodeCheck,false,result(count,total),1);
    };
    await apply("v1",scenario==="baseline"?4:3);
    assert.equal(e.claimReview(scenario!=="omission"),true);
    assert.equal(e.claimReview(true),false);
    await apply(scenario==="revert"?"original":scenario==="repeat"?"v1":"v2",scenario==="same"?3:2,scenario==="fewer tests"?4:5);
    if(scenario==="same")assert.match(e.guidance,/Change approach/);
    assert.equal(e.claimReview(true),scenario==="improves",scenario);
    if(scenario==="improves"){
      await apply("v3",1);
      assert.equal(e.claimReview(true),false);
      assert.equal(e.repairState.rechecks,2);
    }
    assert.equal(e.currentPatchVerified,false);
  }
});
test("a failed plan snapshot expires on an abnormal exit, arbitrary tool or drift during a read",async()=>{
  for (const reason of ["exit","timeout","shell","drift","patch"]){
    let revision="edited";
    const e=new WorkEvidence(nodeCheck,async()=>revision,[],"base");
    await e.record(undefined,true,"",null,true);
    await e.record(nodeCheck,false,report(1),1);
    await e.record("Get-Content a.js",true,"ok",0);
    assert.equal(e.hasPlanSnapshot,true);
    if(reason==="drift")revision="other";
    if(reason==="patch")await e.record(undefined,true,"",null,true);
    else if(reason==="shell" || reason==="drift")await e.record(reason==="shell"?"build":"Get-Content a.js",true,"ok",0);
    else await e.record(nodeCheck,false,"error",reason==="exit"?2:null);
    assert.equal(e.hasPlanSnapshot,false,reason);
    assert.equal(e.claimReview(true),false,reason);
    await e.record(nodeCheck,true,"pass",0);
    assert.equal(e.hasPlanSnapshot,true);
  }
});
test("unchanged Node failures stop a repeat even when timing changes",async()=>{
  const e=new WorkEvidence(nodeCheck,async()=>"updated",[],"original");
  await e.record(nodeCheck,false,report(1),1);
  await e.record(undefined,true,"",null,true);
  await e.record(nodeCheck,false,report(2.4),1);
  assert.match(e.guidance,/persists/);
  assert.equal(e.stalled,false);
  await e.record(nodeCheck,false,report(3.1),1);
  assert.equal(e.stalled,true);
  assert.equal(e.verification.current,false);
});
test("repeated diagnostic loops warn then stop without echoing test output",async()=>{
  for(const width of [2,3,4]){
    const e=new WorkEvidence(nodeCheck,async()=>"changed");
    for(let i=1;i<=3;i++){
      await e.record(nodeCheck,false,report(i),1);
      for(let j=1;j<width;j++)await e.record("Get-Content f"+j,true,"PRIVATE_SOURCE",0);
      assert.equal(e.stalled,i===3);
      assert.doesNotMatch(e.guidance,/PRIVATE_/);
      if(i===2)assert.match(e.guidance,/reads and failed checks/);
    }
    assert.equal(e.verification.current,false);
  }
});
test("changed evidence, edits, unknown outcomes and arbitrary commands break a diagnostic loop",async()=>{
  for(const change of [
    [nodeCheck,false,report(4,1),1], [nodeCheck,false,report(4),2],
    [nodeCheck,false,report(4),null], [nodeCheck,true,"ok",0],
    ["Get-Content f",true,"updated",0], [undefined,true,"",null,true],
    ["npm run build",true,"",0], ["npm run build",false,"",1]
  ]){
    const e=new WorkEvidence(nodeCheck,async()=>"changed");
    const pair=async()=>{
      await e.record(nodeCheck,false,report(1),1);
      await e.record("Get-Content f",true,"old",0);
    };
    await pair();await pair();
    assert.match(e.guidance,/reads and failed checks/);
    await e.record(...change);
    assert.equal(e.stalled,false);
    assert.doesNotMatch(e.guidance,/reads and failed checks/);
    await pair();
    assert.equal(e.stalled,false);
  }
});
test("falling failure counts only guide repair, with no promotion to verified",async()=>{
  for(const [result,hint] of [
    [report(4,1),/Fewer tests/],
    [report(4,1).replace("todo 0","todo 1"),/regression/],
    [report(4,1)+"\nℹ tests 2",/regression/],
    [report(4,1).replace("skipped 0","skipped 1"),/regression/],
    [report(4,2).replace("PRIVATE_ASSERTION","actual 44ms"),/regression/]
  ]){
    const e=new WorkEvidence(nodeCheck,async()=>"updated",[],"original");
    await e.record(nodeCheck,false,report(1),1);
    await e.record(undefined,true,"",null,true);
    await e.record(nodeCheck,false,result,1);
    assert.match(e.guidance,hint);
    assert.doesNotMatch(e.guidance,/PRIVATE_ASSERTION/);
    assert.equal(e.currentPatchVerified,false);
    assert.equal(e.checkpoints,0);
  }
});

const file=(relative,text="")=>({relative,kind:"text",base64:Buffer.from(text).toString("base64")});
test("routes, scoped aliases, lazy TSX, styles and related tests survive an oversized file list",()=>{
  const snapshot=Array.from({length:1400},(_,i)=>file("site/lib/file"+i+".ts"));
  snapshot.push(file("site/tsconfig.json",JSON.stringify({compilerOptions:{baseUrl:".",paths:{
    "@/*":["missing/*","src/*"],"@/controls/*":["src/ui/*"],"bad/*":["../external/*"]
  }}})),
    file("site/src/app/(internal)/orders/[id]/page.tsx",'const Page=lazy(()=>import("@/routes/invoice.js")); import "bad/private"'),
    file("site/src/routes/invoice.tsx",'export {Filter} from "@/controls/filter";'),
    file("site/src/ui/filter.tsx",'import "./filter.module.css"; import "@/routes/invoice";'),
    file("site/src/controls/filter.tsx"),file("site/src/ui/filter.module.css"),
    file("site/test/filter.spec.tsx"),file("external/private.ts"),file("site/src/app/team/page.tsx"));
  const prompt="修复 /orders/182 筛选";
  const names=sourceEntries(snapshot,"site",prompt,true);
  assert.deepEqual(names,["site/src/app/(internal)/orders/[id]/page.tsx","site/src/routes/invoice.tsx",
    "site/src/ui/filter.tsx","site/src/ui/filter.module.css","site/test/filter.spec.tsx"]);
  const index=projectIndex(snapshot.map(f=>f.relative),prompt,true,"site",names);
  assert.ok(names.every(n=>index.includes(n)));
  assert.equal(index.length,80);
});
test("named server module brings related tests, bounded JSON hints do not execute project loaders",()=>{
  const files=[file("src/billing.ts",'import "./rates";import "@/secret"'),file("src/rates.ts"),
    file("test/rates.test.mjs"),file("tsconfig.json",'{"extends":"../private",}'),file("src/secret.ts")];
  const actual=sourceEntries(files,undefined,"fix src/billing.ts");
  assert.deepEqual(actual,["src/billing.ts","src/rates.ts","test/rates.test.mjs"]);
  const flood=[file("src/main.ts",Array.from({length:150},(_,i)=>'import "./t'+i+'";').join("")),
    ...Array.from({length:150},(_,i)=>file("src/t"+i+".ts"))];
  assert.ok(sourceEntries(flood,undefined,"",true).length<=48);
});
test("baseline and regression feedback stays local and a successful new patch permits only one further retry",async()=>{
  let revision="original";
  const evidence=new WorkEvidence("npm test",async()=>revision,[],revision);
  const patch=async v=>{revision=v;await evidence.record(undefined,true,"",null,true);};
  const verify=async error=>evidence.record("npm test",!error,error??"OK",error?1:0);
  assert.ok(evidence.takeTruncationRetry());
  await verify("PRIVATE_FIXTURE");
  assert.match(evidence.guidance,/baseline failure/);
  await patch("a");await verify("PRIVATE_FIXTURE");
  assert.match(evidence.guidance,/persists/);
  assert.ok(!evidence.takeTruncationRetry());
  await patch("b");await verify("PRIVATE_OTHER");
  assert.match(evidence.guidance,/regression/);
  assert.doesNotMatch(evidence.guidance,/PRIVATE/);
  await patch("original");await verify();
  assert.ok(!evidence.takeTruncationRetry());
  await patch("fixed");await verify();
  assert.equal(evidence.guidance,"");
  assert.ok(evidence.takeTruncationRetry());
  await patch("later");await verify();
  assert.ok(!evidence.takeTruncationRetry());
});
test("without a verified baseline or after invalidation a second retry is denied",async()=>{
  for(const base of ["base",undefined]){
    const e=new WorkEvidence("test",async()=>"new",[],base);
    assert.ok(e.takeTruncationRetry());
    await e.record(undefined,true,"",null,true);
    await e.record("test",true,"ok",0);
    if(base)e.invalidateUnless("another");
    assert.ok(!e.takeTruncationRetry());
  }
});
test("a flaky check passing on repeat cannot earn another recovery",async()=>{
  const e=new WorkEvidence("test",async()=>"patch",[],"original");
  assert.ok(e.takeTruncationRetry());
  await e.record(undefined,true,"",null,true);
  await e.record("test",false,"flaky",1);
  await e.record("test",true,"ok",0);
  assert.equal(e.checkpoints,0);
  assert.ok(!e.takeTruncationRetry());
});
