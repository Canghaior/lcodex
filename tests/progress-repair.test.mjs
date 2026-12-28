import {test} from "node:test";
import assert from "node:assert/strict";
import { WorkEvidence } from "../dist/src/main/engine/work-evidence.js";
import { projectIndex,sourceEntries } from "../dist/src/main/engine/project-index.js";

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
