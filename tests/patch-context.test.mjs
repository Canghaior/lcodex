import {test} from "node:test";
import assert from "node:assert/strict";
import {misplacedHunk} from "../dist/src/main/engine/patch-context.js";
import {SessionProgress} from "../dist/validation/session-progress.js";
import {sourceCase} from "./upstream-modules.mjs";
const file=(relative,text)=>({relative,kind:"text",base64:Buffer.from(text).toString("base64")});
const snap=[file("src/base.css","b\nc\n"),file("src/theme.css","\ufeffa\r\nb\r\n")];
test("reserve the last verification after a failed check in a metered workflow",()=>{
  const progress=new SessionProgress("node --test",true,{requests:7,tools:60,toolRounds:32},true);
  assert.match(progress.instruction(1),/baseline test first/);
  progress.resumeVerification({lastExit:1,current:true});
  assert.match(progress.instruction(2),/one batch/);
  assert.doesNotMatch(progress.instruction(2,60,32,true),/one batch/);
  assert.match(progress.instruction(5),/Only two tool responses remain/);
  assert.doesNotMatch(progress.instruction(4),/Only two tool responses remain/);
  progress.resumeVerification({lastExit:0,current:true});
  assert.doesNotMatch(progress.instruction(5),/Only two tool responses remain/);
});
test("upstream regression harness changes only one pinned implementation",()=>{
  for(const name of ["ccount","longest-streak","space-separated-tokens"]){
    const {initial,target}=sourceCase(name);
    assert.deepEqual(Object.keys(target).filter(k=>initial[k]!==target[k]),["index.js"]);
  }
  assert.throws(()=>sourceCase("../demo"),/MODULE_SOURCE/);
});
const patch=rest=>"*** Begin Patch\n*** Update File: src/theme.css\n@@\n-a\n+A\n b\n"+rest+"*** End Patch\n";
test("reject a hunk from a neighboring file before dispatch, including mixed newlines",()=>{
  assert.equal(misplacedHunk(patch(""),snap),false);
  assert.equal(misplacedHunk(patch("@@\n b\n-c\n+C\n"),snap),true);
  assert.ok(misplacedHunk(patch("@@\n b\n-c\n+C\n").replace("src/theme.css","D:\\copy\\src\\theme.css"),snap,"D:\\copy"));
  assert.equal(misplacedHunk(patch("*** Update File: src/base.css\n@@\n b\n-c\n+C\n"),snap),false);
  assert.equal(misplacedHunk(patch("*** Add File: src/demo.css\n+new\n"),snap),false);
});
