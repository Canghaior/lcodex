import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync,writeFileSync } from "node:fs";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { waitForFreshDesktop } from "./desktop-helpers.mjs";

test("a renderer loss during a pending request restores the draft and settles just once",{timeout:90000},async()=>{
  const run=createRunDirectory("ui recovery");
  const project=path.join(run.root,"project");
  mkdirSync(project);mkdirSync(path.join(run.root,"temp"));
  writeFileSync(path.join(project,"index.js"),"export const v=0;\n");
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA)$/i.test(k)));
  Object.assign(env,{LCODEX_DESKTOP_TEST_ROOT:run.root,TEMP:path.join(run.root,"temp"),TMP:path.join(run.root,"temp")});
  const packaged=process.env.LCODEX_MEDIA_PACKAGE;
  const profile=path.join(run.root,"desktop");
  if(packaged){
    assert.ok(packaged.startsWith(path.resolve(".local/releases-")) && packaged.endsWith("win-unpacked\\lcodex.exe"));
    mkdirSync(profile);
  }
  const app=await _electron.launch({executablePath:packaged||electronPath,env,args:packaged?["--user-data-dir="+profile]:["."],cwd:packaged?run.root:path.resolve(".")});
  let passed=false;
  try {
    const page=await waitForFreshDesktop(app);
    const png=await app.evaluate(({dialog,nativeImage},dir)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[dir]});
      globalThis.counters={dialogs:0,lookups:0,requests:0};
      dialog.showMessageBox=async(_win,{title})=>{
        globalThis.counters.dialogs++;
        return {response:title==="确认图片请求"?1:0};
      };
      globalThis.fetch=async(_url,init)=>{
        if(init.method==="GET"){
          globalThis.counters.lookups++;
          return Response.json({data:[{id:"deepseek-flash"}]});
        }
        globalThis.counters.requests++;
        await new Promise(resolve=>{globalThis.release=resolve;});
        return Response.json({status:"completed",output:[{type:"message",role:"assistant",content:[{type:"output_text",text:"recovered sample"}]}],
          usage:{input_tokens:400,output_tokens:100}});
      };
      return nativeImage.createFromBitmap(Buffer.alloc(128*128*4,255),{width:128,height:128}).toPNG().toString("base64");
    },project);
    const request=async cmd=>{
      const reply=await page.evaluate(c=>window.lcodex.request(c),cmd);
      assert.ok(reply.ok,reply.code);
      return reply;
    };
    const chatId=(await request({type:"choose-project"})).state.activeChatId;
    const provider="deepseek";
    await request({type:"set-key",provider,key:"sk-synthetic-image-test-local"});
    if(packaged)await request({type:"configure-budget",provider,totalMicros:10000000,trialMicros:1000000});
    await request({type:"confirm-price",provider});
    await request({type:"save-draft",chatId,text:"pending local draft"});
    await page.evaluate(cmd=>{void window.lcodex.request(cmd);},{type:"media-run",provider,chatId,mode:"view",prompt:"sample",png});
    const check=async predicate=>{
      for(let n=0;n<100;n++){
        if(await app.evaluate(predicate))return;
        await new Promise(r=>setTimeout(r,120));
      }
      throw Error("RECOVERY_TIMEOUT");
    };
    await check(()=>!!globalThis.release);
    // Observe from the main process, since the original page no longer exists.
    const lose=()=>app.evaluate(({BrowserWindow})=>new Promise((resolve,reject)=>{
      const wc=BrowserWindow.getAllWindows()[0].webContents;
      const timer=setTimeout(()=>reject(Error("NO_RECOVERY")),15000);
      wc.once("did-finish-load",()=>{clearTimeout(timer);resolve(true);});
      wc.forcefullyCrashRenderer();
    }));
    await lose();
    await app.evaluate(()=>globalThis.release());
    await check(async({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
      '(async()=>{const r=await window.lcodex.request({type:"snapshot"});return r.ok&&!r.state.busy&&r.state.budget.pending===0})()'));
    await lose();
    const result=await app.evaluate(async({BrowserWindow},chatId)=>{
      const wc=BrowserWindow.getAllWindows()[0].webContents;
      const invoke=c=>wc.executeJavaScript("window.lcodex.request("+JSON.stringify(c)+")");
      const draft=(await invoke({type:"read-draft",chatId})).draft;
      const {state}=await invoke({type:"snapshot"});
      return {draft,active:state.activeChatId,counters:globalThis.counters,amount:state.budget.committed,
        answers:state.chats.find(c=>c.id===chatId).messages.filter(m=>m.role==="assistant" && m.text?.includes("recovered sample")).length};
    },chatId);
    assert.deepEqual(result,{draft:"pending local draft",active:chatId,counters:{dialogs:2,lookups:1,requests:1},amount:0.0016,answers:1});
    passed=true;
  } finally {
    await app.evaluate(()=>globalThis.release?.()).catch(()=>{});
    await app.close();
    if(passed)run.cleanup();
  }
});
