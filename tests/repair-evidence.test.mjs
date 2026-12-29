import assert from "node:assert/strict";
import test from "node:test";
import {repairEvidence} from "./repair-evidence.mjs";

const verify="node --test; exit $LASTEXITCODE";
const pass={title:verify,status:"completed",exitCode:0};
const fail={title:verify,status:"failed",exitCode:1};
const edit={title:"修改文件",status:"completed",exitCode:null};
const read={title:"Get-Content lib/src.js",status:"completed",exitCode:0};
const trace=(...tools)=>repairEvidence(tools,verify);
test("a failed recheck followed by another edit and pass is a repair",()=>{
  const result=trace(fail,read,edit,fail,read,edit,pass);
  assert.deepEqual(result,{checks:[1,1,0],reads:1,edits:2,verified:true,repair:true});
  assert.equal(trace(fail,edit,pass).verified,true);
});
test("a green rerun, repeated baseline, unrelated check and stale pass cannot claim a repair",()=>{
  for(const tools of [[fail,edit,pass],[fail,fail,edit,pass],[fail,edit,fail,pass],
    [fail,edit,fail,{...edit,status:"failed"},pass],[fail,edit,{...fail,title:"other"},edit,pass],
    [edit,fail,edit,fail,edit,pass],[fail,edit,fail,edit,pass,edit]])
    assert.equal(trace(...tools).repair,false);
  assert.equal(trace(edit,fail,edit,pass).verified,false);
  assert.equal(trace(fail,edit,pass,edit).verified,false);
});
