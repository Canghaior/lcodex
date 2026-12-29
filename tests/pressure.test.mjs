import test from "node:test";
import assert from "node:assert/strict";
import { reduceReads, retryLookup } from "../dist/src/main/engine/pressure.js";
import { WorkEvidence } from "../dist/src/main/engine/work-evidence.js";

test("pressure keeps latest reads, errors, user directions and unmodified engine input", () => {
  const input=[{role:"user",content:"requirements"}];
  for (let i=0;i<8;i++) {
    input.push({type:"function_call",call_id:String(i),name:"exec_command",arguments:JSON.stringify({cmd:i===1?"npm test":"Get-Content main.py"})},
      {type:"function_call_output",call_id:String(i),output:"Process exited with code "+Number(i===0)+"\n"+String(i%7).repeat(3000)});
  }
  const request={input}, before=JSON.stringify(request);
  assert.equal(reduceReads(request,100000),request);
  const after=reduceReads(request,30000);
  assert.deepEqual(after.input.slice(0,5),input.slice(0,5));
  assert.deepEqual(after.input.slice(-6),input.slice(-6));
  assert.equal(JSON.stringify(request),before);
  assert.ok(JSON.stringify(after).length<before.length-5000);
});
test("a successful patch under fee pressure condenses stale reads but keeps the patch, tests and newer reads",()=>{
  const read = id=>[{type:"function_call",call_id:id,name:"exec_command",arguments:JSON.stringify({cmd:"Get-Content -Raw game.js"})},
    {type:"function_call_output",call_id:id,output:"Chunk ID: x\nProcess exited with code 0\nOutput:\n"+id.repeat(4000)}];
  const input=[...read("a"),{type:"custom_tool_call_output",output:"Exit code: 0\nSuccess"},...read("b")];
  const failed=structuredClone(input);
  failed[1].output="Chunk ID: a\nProcess exited with code 1\nOutput:\n"+failed[1].output;
  assert.deepEqual(reduceReads({input:failed},262144,true).input,failed);
  const reduced=reduceReads({input},262144,true);
  assert.ok(reduced.input[1].output.length < 1100);
  assert.deepEqual(reduced.input.slice(2),input.slice(2));
});
test("temporary DNS failure retries once only, no HTTP, timeout or abort retries",async()=>{
  for(const code of ["EAI_AGAIN","ETIMEDOUT","ECONNRESET","HTTP_503"]){
    let calls=0, retries=0;
    const transport=retryLookup(async()=>{calls++;throw new TypeError("offline",{cause:{code,hostname:"example.test",syscall:"getaddrinfo"}})},()=>retries++);
    for(let i=0;i<2;i++) await assert.rejects(transport("https://example.test"));
    assert.equal(retries,Number(code==="EAI_AGAIN")); assert.equal(calls,2+retries);
  }
});
test("quoted Chinese paths participate in read tracking",async()=>{
  const work=new WorkEvidence("test",async()=>"same");
  await work.record("test",true,"");
  for(let i=0;i<4;i++) assert.ok(await work.record("Get-Content -LiteralPath '目录/测试 文件.js'",true,"data"));
  assert.ok(work.stalled);
});
test("large successful Select-String reads are condensed only for simple searches, never checks or pipelines",()=>{
  const cmd='Select-String -Path src/Orders.js -Pattern "handleNextPage|handleClick" -Context 4,10';
  const output="Process exited with code 0\n"+"a".repeat(10000);
  const reduce=(value,verification="")=>reduceReads({input:[
    {type:"function_call",call_id:"s",name:"exec_command",arguments:JSON.stringify({cmd:value})},
    {type:"function_call_output",call_id:"s",output},
    {type:"custom_tool_call_output",output:"Exit code: 0\nSuccess"}
  ]},262144,true,verification).input[1].output;
  assert.ok(reduce(cmd).length<1100);
  assert.ok(reduce("Select-String -Path src/page.js -Pattern 'handleNextPage|pagination =' -Context 3,12").length<1100);
  const combined='Get-Content -Raw entry.js; Write-Output "`n---README---"; Get-Content -Raw README.md';
  assert.ok(reduce(combined).length<1100);
  assert.ok(reduce("Get-Content src/page.js | Select-Object -Skip 150 -First 160").length<1100);
  assert.equal(reduce(combined+"; npm test"),output);
  assert.equal(reduce(combined,combined),output);
  assert.equal(reduce(cmd,cmd),output);
  for(const value of [cmd+" | Out-File x",cmd+"; npm test",cmd.replace("handleClick","$(npm test)")])
    assert.equal(reduce(value),output);
});
