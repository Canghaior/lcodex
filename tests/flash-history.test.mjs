import test from "node:test";
import assert from "node:assert/strict";
import { compactFlashHistory, FLASH_TRANSCRIPT_BYTES } from "../dist/src/main/engine/flash-history.js";
const cap = 262144;
const size = x => Buffer.byteLength(JSON.stringify(x));
const goal = {type:"message", role:"user", content:"保留入口，完善游戏"};
const policy = {type:"message", role:"system", content:"Keep all safety rules"};
const thought = n => ({type:"reasoning",content:[{type:"reasoning_text",text:"z".repeat(n)}]});
const command = id => ({type:"function_call",name:"exec_command",call_id:id,arguments:JSON.stringify({cmd:"Get-Content main.py"})});
const result = (id,code=0) => ({type:"function_call_output",call_id:id,
  output:"Chunk ID: aaa\nWall time: 0.4 seconds\nProcess exited with code "+code+"\nOutput:\nold-data"});
const patch = id => ({type:"custom_tool_call",name:"apply_patch",call_id:id,input:"*** Begin Patch\n*** Add File: app.py\n+pass\n*** End Patch"});
const written = id => ({type:"custom_tool_call_output",call_id:id,output:"Exit code: 0\nWall time: 0.7 seconds\nOutput:\nApplied"});
const last = [thought(12000),patch("tail"),written("tail")];

test("six old batches do not manufacture assistant turns before reasoning, commentary and a patch",()=>{
  const input=[policy,goal];
  for(let n=0;n<6;n++) input.push(thought(11000),command("r"+n),{...result("r"+n),output:"Process exited with code 0\n"+"a".repeat(6500)});
  const latest=[thought(116000),{type:"message",role:"assistant",phase:"commentary",
    content:[{type:"output_text",text:"Updating the UI."}]},patch("latest"),written("latest"),policy];
  const body={input:[...input,...latest]};
  const saved=structuredClone(body);
  const out=compactFlashHistory(body,cap);
  assert.deepEqual(saved,body);
  assert.deepEqual(out.input.slice(-latest.length),latest);
  assert.deepEqual(out.input.filter(x=>x.role==="assistant"),[latest[1]]);
  assert.equal(out.input[2].role,"user");
  assert.ok(out.input[2].content.length>=4);
  assert.ok(out.input[2].content.every(p=>p.type==="input_text" && p.text.startsWith("Local history checkpoint")));
});

test("284245-byte preflight preserves roles, closed parallel results, current instructions and the newest round",()=>{
  const req={model:"deepseek-flash",input:[policy,goal,thought(1),command("a"),command("b"),result("b",1),result("a"),...last,policy]};
  req.input[2]=thought(284246-size(req));
  assert.equal(size(req),284245);
  const original=structuredClone(req), out=compactFlashHistory(req,cap);
  assert.deepEqual(req,original);
  assert.ok(size(out)<cap*0.75);
  assert.deepEqual(out.input.slice(0,2),[policy,goal]);
  assert.deepEqual(out.input.slice(-4),[...last,policy]);
  assert.equal(out.input[2].role,"user");
  assert.equal(out.input[2].content[0].type,"input_text");
  assert.match(out.input[2].content[0].text,/"exit":1/);
  assert.ok(!JSON.stringify(out).includes("old-data"));
});

test("successive reductions are deterministic, bounded and contain no executable historical patches",()=>{
  const input=[goal];
  for(let i=0;i<40;i++) input.push(thought(76000),patch("p"+i),written("p"+i));
  const req={input:[...input,...last]};
  assert.ok(size(req)>524288 && size(req)<FLASH_TRANSCRIPT_BYTES);
  const out=compactFlashHistory(req,cap);
  assert.deepEqual(out,compactFlashHistory(req,cap));
  assert.ok(size(out)<cap);
  assert.deepEqual(out.input.slice(-3),last);
  assert.ok(out.input.some(x=>x.role==="user"&&Array.isArray(x.content)&&x.content[0].text.includes("Add File: app.py")));
  assert.deepEqual(out.input.filter(x=>x.call_id).map(x=>x.call_id),["p39","p39","tail","tail"]);
});

test("small requests, unconfirmed exits, missing results, duplicate IDs and unknown tool types are never folded",()=>{
  for(const batch of [[command("a")],[command("b"),result("wrong")],[command("c"),written("c")],
    [patch("d"),written("d"),patch("d"),written("d")],[{...command("e"),name:"custom"},result("e")],
    [command("f"),{...result("f"),output:"Process running with session ID 2"}]]) {
    const req={input:[goal,thought(280000),patch("first"),written("first"),...batch]};
    assert.equal(compactFlashHistory(req,cap),req);
  }
  for(const input of [[goal,...last],[{...goal,content:"x".repeat(cap)},...last]]) {
    const req={input}; assert.equal(compactFlashHistory(req,cap),req);
  }
});
