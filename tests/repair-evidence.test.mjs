import assert from "node:assert/strict";
import test from "node:test";
import {inspectedSources,repairEvidence} from "./repair-evidence.mjs";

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
  assert.equal(trace(fail,edit,pass,{...pass,status:"failed"}).verified,false);
});

test("literal PowerShell loops require matching labelled complete sources",()=>{
  const src={"a.js":"const one=1;\nconst two=2;\n","b.js":"const one=1;\nconst three=3;\n"};
  const title="Get-ChildItem -Name *.js; foreach ($f in 'a.js','b.js') { Write-Output \"--- $f ---\"; Get-Content $f }";
  const output="a.js\nb.js\n--- a.js ---\n"+src["a.js"]+"--- b.js ---\n"+src["b.js"];
  const count=(override={})=>inspectedSources([{...read,title,output,...override}],verify,src,Object.keys(src));
  assert.equal(count(),2);
  assert.equal(count({output:output.replace("const two=2;","")}),1);
  assert.equal(count({output:"a.js\nb.js"}),0);
  assert.equal(count({title:title.replace("Content $f","Content $other")}),0);
  assert.equal(count({title:"Write-Output 1; "+title}),0);
});
test("inspection requires a successful source read with matching content before edits",()=>{
  const initial={"lib/src.js":"  return sourceValue;\n","index.js":"export default value;\n"};
  const count=(...tools)=>inspectedSources(tools,verify,initial,Object.keys(initial));
  const hit={...read,output:"  return sourceValue;\r\n"};
  const search={...read,title:"Select-String -Path '.\\index.js' -Pattern export",output:"index.js:1:export default value;"};
  assert.equal(count(hit,hit,search,edit),2);
  assert.equal(count(hit,edit,search),1);
  assert.equal(count({...hit,title:"Get-Content lib/src.js,index.js",output:hit.output+initial["index.js"]}),2);
  assert.equal(count({...hit,status:"failed"},read,{...search,output:""},
    {...hit,title:"Get-Content test.js"},{...hit,title:"Get-Content old/lib/src.js"},
    {...fail,output:hit.output},edit,hit),0);
});
