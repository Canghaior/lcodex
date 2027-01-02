import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {mkdirSync, readFileSync, realpathSync, writeFileSync} from "node:fs";
import { _electron } from "playwright-core";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";
import { responseFor } from "./plan-c-fixtures.mjs";

for (const heavy of [false, true]) test(heavy
  ? "packaged Flash compacts a transcript above 512 KiB, preserves the latest tool pair and finishes without replay"
  : "packaged Flash recovers twice with real edit progress, splits a large patch and writes only complete edits",{timeout:180000},async()=>{
  const executable=realpathSync(process.env.LCODEX_PACKAGE_EXECUTABLE ?? ".local/releases/win-unpacked/lcodex.exe");
  assert.ok(executable.toLowerCase().startsWith(path.resolve(".local").toLowerCase()+path.sep));
  const run=createRunDirectory("flash recovery package"), project=path.join(run.root,"example");
  const profile=path.join(run.root,"profile"), temp=path.join(run.root,"temp");
  for(const dir of [project,profile,temp])mkdirSync(dir);
  const file=path.join(project,"main.py");
  writeFileSync(file,"x = 0\n");
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>["PATH","SYSTEMROOT","WINDIR","COMSPEC","PATHEXT","USERPROFILE","APPDATA","LOCALAPPDATA"].includes(k.toUpperCase())));
  Object.assign(env,{TEMP:temp,TMP:temp});
  const launch=()=>_electron.launch({executablePath:executable,args:["--user-data-dir="+profile],cwd:run.root,env});
  const patch=(n,before,after)=>({type:"custom_tool_call",name:"apply_patch",id:"patch-"+n,call_id:"call-"+n,status:"completed",
    input:"*** Begin Patch\n*** Update File: main.py\n@@\n-x = "+before+"\n+x = "+after+"\n*** End Patch"});
  const wires=[];
  for(const [i,item] of [
    {type:"function_call",name:"exec_command",id:"read",call_id:"read1",status:"completed",arguments:JSON.stringify({cmd:"Get-Content main.py"})},
    patch(1,0,999),patch(2,0,1),patch(3,1,999),patch(4,1,2),patch(5,2,"3".repeat(35000)),patch(6,2,3),
    {...patch(7),input:"*** Begin Patch\n*** Add File: broken.py\nnot prefixed\n*** End Patch"},
    {...patch(8),input:"*** Begin Patch\n*** Add File: starfighter/model.py\n+class GameModel:\n\n+    score = 0\n*** End Patch"},
    {...patch(9),input:"*** Begin Patch\n*** Add File: starfighter/app.py\n+BAD = True\n*** Delete File: main.py\n*** Add File: main.py\n+x = 999\n*** End Patch"},
    patch(10,3,4),
    {id:"final",type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:"Done.",annotations:[]}]}
  ].entries()){
    const cut=i===1 || i===3;
    const raw=await responseFor(item,i+1,cut).text();
    const wire=heavy && !cut ? raw.replaceAll("Synthetic reasoning "+(i+1)+", preserve for next request.", "abcdefgh".repeat(14000)) : raw;
    wires.push(cut?wire.replace('"status":"incomplete"','"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}')
      .replaceAll('"output_tokens":100','"output_tokens":65536').replaceAll('"total_tokens":150','"total_tokens":65586'):wire);
  }
  let app,clean=false;
  try{
    app=await launch();
    let page=await waitForFreshDesktop(app);
    const send=async cmd=>{
      const reply=await page.evaluate(cmd=>window.lcodex.request(cmd),cmd);
      assert.ok(reply.ok,reply.code);
      return reply.state;
    };
    await app.evaluate(({dialog},{project,wires})=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[project]});
      globalThis.observed=[];
      globalThis.fetch=async(url,init)=>{
        if(url!=="https://api.deepseek.com/responses")throw Error("Unexpected transport");
        const body=JSON.parse(init.body);
        const input=JSON.stringify(body.input);
        for (const item of body.input) {
          if (!Array.isArray(item.content)) continue;
          for (const part of item.content) if (part.text?.startsWith("Local history checkpoint") &&
            (item.role!=="user" || part.type!=="input_text")) return new Response(null,{status:400});
        }
        const index=globalThis.observed.push({bytes:Buffer.byteLength(init.body),goal:input.includes("请分步修改 main.py"),
          summary:input.includes("Local history checkpoint"),latest:body.input.filter(x=>x.type?.endsWith("call_output")).at(-1)?.call_id,
          cap:body.max_output_tokens,effort:body.reasoning.effort,model:body.model,
          duplicate:JSON.stringify(body.input).includes("targeted one file more than once"),leaked:JSON.stringify(body.input).includes("x = 999"),split:JSON.stringify(body.input).includes("patch byte limit")})-1;
        if(!wires[index])throw Error("Unexpected retry");
        return new Response(wires[index],{headers:{"content-type":"text/event-stream"}});
      };
    },{project,wires});
    await page.getByRole("button",{name:"设置",exact:true}).click();
    await page.getByRole("button",{name:"不设应用金额上限",exact:true}).click();
    await page.getByRole("button",{name:"恢复并保存金额上限",exact:true}).waitFor();
    await page.getByRole("button",{name:"关闭设置",exact:true}).click();
    const state=await send({type:"choose-project"});
    assert.equal(state.budget.amountUncapped,true);
    await send({type:"confirm-price",provider:"deepseek"});
    await send({type:"set-key",provider:"deepseek",key:"sk-synthetic-flash-desktop-recovery"});
    const chatId=state.activeChatId;
    await send({type:"set-mode",mode:"write",chatId});
    await send({type:"send",chatId,profile:"deep",text:"请分步修改 main.py，检查结果。"});
    let end;
    for(let i=0;i<1100;i++){
      end=await send({type:"snapshot"});
      if(!end.busy)break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    const chat=end.chats.find(c=>c.id===chatId);
    assert.equal(chat.execution,"ended",chat.error);
    const seen=await app.evaluate(()=>globalThis.observed);
    assert.deepEqual(seen.map(r=>r.cap),[65536,65536,131072,65536,131072,65536,65536,65536,65536,65536,65536,65536]);
    assert.ok(seen.every(r=>r.effort==="high" && r.model==="deepseek-flash" && !r.leaked));
    assert.ok(seen[6].split);
    if(heavy) {
      assert.ok(chat.stats.autoCompacted);
      assert.ok(seen.every(r=>r.bytes<=262144 && r.goal));
      assert.ok(seen.filter(r=>r.summary).length>=4);
      assert.equal(seen.at(-1).latest,"call-10");
      await page.getByText(/已自动压缩较早的工具记录/).first().waitFor({timeout:8000});
    }
    assert.ok(seen[10].duplicate);
    assert.throws(()=>readFileSync(path.join(project,"starfighter/app.py")),{code:"ENOENT"});
    assert.equal(chat.stats.truncationAttempts,2);
    assert.equal(chat.stats.recoveringOutput,false);
    assert.equal(chat.stats.splitPatch,true);
    assert.equal(chat.stats.autoApply,"applied");
    assert.equal(chat.verification,"unverified");
    assert.equal(chat.stats.replannedPatch,true);
    assert.equal(chat.tools.length,6);
    assert.throws(()=>readFileSync(path.join(project,"broken.py")),{code:"ENOENT"});
    assert.equal(readFileSync(path.join(project,"starfighter/model.py"),"utf8").replaceAll("\r",""),"class GameModel:\n\n    score = 0\n");
    assert.equal(readFileSync(file,"utf8").trim(),"x = 4");
    assert.equal(end.budget.committed,(2*65536*8+10*100*8+12*50*2)/1e6);
    await app.close();app=await launch();page=await app.firstWindow();
    await page.getByRole("button",{name:"设置",exact:true}).waitFor();
    const after=await send({type:"snapshot"});
    assert.equal(after.budget.amountUncapped,true);
    if(heavy) assert.equal(after.chats.find(c=>c.id===chatId).stats.autoCompacted,true);
    assert.equal(after.budget.committed,end.budget.committed);
    clean=true;
  } finally {await stopAndCloseDesktop(app); if(clean)run.cleanup();}
});
