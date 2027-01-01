// Tools and isolated filesystem are real here. Only validated synthetic
// changes can be replayed. Never forward the desktop ledger to a provider.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { _electron } from "playwright-core";
import electron from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";
import { createDispatch, writeTree } from "./dispatch-fixture.mjs";
import { createConsole } from "./react-fixture.mjs";
import { responseFor } from "./plan-c-fixtures.mjs";

function replay(fixture){
  const report=process.env.LCODEX_DISPATCH_RESULT;
  if(!report) return fixture.target;
  assert.match(report,/^dispatch-[a-f0-9-]{36}$/);
  function read(file){
    const full=path.resolve(".local/reports",report,"result",file);
    assert.equal(realpathSync.native(full),full);
    assert.ok(statSync(full).size<65536);
    return readFileSync(full,"utf8");
  }
  const links=[...read("index.html").matchAll(/<link rel="stylesheet" href="(ui\/[a-f0-9]{6}\.css)">/g)];
  assert.equal(links.length,3);
  const edits=Object.fromEntries(fixture.active.map((n,i)=>[n,read(links[i][1])]));
  // Exact independent fixture values are required before a replay may run.
  for(const n of fixture.active) assert.equal(edits[n],fixture.target[n]);
  return edits;
}

function reactReplay(report){
  assert.match(report,/^react-[a-f0-9-]{36}(?:-resume-[a-f0-9-]{36})?$/);
  const safe=relative=>{
    const file=path.resolve(".local/reports",report,relative);
    assert.equal(realpathSync.native(file),file);
    return file;
  };
  const files=readdirSync(safe("result/src"));
  const ids=[/^Desk([a-f0-9]{4})\.tsx$/,/^skin([a-f0-9]{4})\.css$/,/^pick([a-f0-9]{4})\.ts$/]
    .map(re=>files.map(f=>f.match(re)?.[1]).find(Boolean));
  const fixture=createConsole(ids);
  for(const [name,expected] of Object.entries(fixture.target)){
    const file=safe("result/"+name);
    assert.equal(statSync(file).size,Buffer.byteLength(expected));
    assert.equal(readFileSync(file,"utf8"),expected);
  }
  const target=safe("1280-target.png");
  assert.ok(statSync(target).size<1024*1024);
  return {...fixture,active:[fixture.view,fixture.logic,fixture.style],png:readFileSync(target,"base64")};
}

const reactReport=process.env.LCODEX_REACT_RESULT;
const cases=[["desktop dispatch: scoped reads, multi-file CSS patch, review and original protection (replay)",false]];
if(reactReport)cases.push(["desktop React: replay observed labels, detect failed filter, repair TS and CSS",true]);
for(const [title,react] of cases)test(title,{timeout:140000},async()=>{
  const run=createRunDirectory("dispatch replay"),dir=path.join(run.root,"web"),temp=path.join(run.root,"temp");
  const fixture=react?reactReplay(reactReport):createDispatch(),edits=react?fixture.target:replay(fixture);
  mkdirSync(temp);
  writeTree(dir,fixture.initial);
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
    ["PATH","SYSTEMROOT","WINDIR","COMSPEC","PATHEXT","USERPROFILE","APPDATA","LOCALAPPDATA"].includes(k.toUpperCase())));
  const command=react?
    "if ((Get-Content -Raw "+fixture.view+") -notmatch 'Pending') { exit 1 }; "+
    "if ((Get-Content -Raw "+fixture.logic+") -notmatch 'Pending') { Write-Output 'FILTER_MISMATCH'; exit 1 }; "+
    "if ((Get-Content -Raw "+fixture.style+") -match 'width:216px') { exit 0 } else { exit 1 }":
    "if ("+fixture.active.map((file,i)=>"((Get-Content -Raw "+file+") -match '"+["height:80px","gap:24px","height:184px"][i]+"')").join(" -and ")+") { exit 0 } else { exit 1 }";
  const cmd=(n,c)=>({id:"f"+n,call_id:"c"+n,type:"function_call",name:"exec_command",status:"completed",arguments:JSON.stringify({cmd:c})});
  const lines=(text,prefix)=>text.trimEnd().split("\n").map(l=>prefix+l).join("\n");
  const patch=(id,files)=>({id,call_id:"patch"+id,type:"custom_tool_call",name:"apply_patch",status:"completed",
    input:"*** Begin Patch\n"+files.map(name=>"*** Update File: "+name+"\n@@\n"+lines(fixture.initial[name],"-")+"\n"+lines(edits[name],"+")).join("\n")+"\n*** End Patch"});
  const steps=[cmd(0,command),cmd(1,react?"Get-Content src/main.tsx":"Get-Content index.html"),fixture.active.map((n,i)=>cmd(i+2,"Get-Content "+n)),
    ...(react?[patch("labels",[fixture.view]),cmd(5,command),patch("repair",[fixture.logic,fixture.style])]:[patch("edit",fixture.active)]),
    cmd(6,command),{id:"final",type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:"样式已调整并验证。",annotations:[]}]}];
  const wires=await Promise.all(steps.map((step,i)=>responseFor(step,i+1).text()));
  let app,passed=false;
  try {
    const packaged=process.env.LCODEX_MEDIA_PACKAGE;
    const profile=path.join(run.root,"desktop");
    if(packaged){
      assert.equal(realpathSync.native(packaged),packaged);
      assert.equal(path.dirname(path.dirname(path.dirname(packaged))),path.resolve(".local"));
      assert.match(path.basename(path.dirname(path.dirname(packaged))),/^releases-[a-z0-9-]+$/);
      assert.equal(path.basename(packaged),"lcodex.exe");
      mkdirSync(profile);
    }
    app=await _electron.launch({executablePath:packaged||electron,args:packaged?["--user-data-dir="+profile]:["."],
      cwd:packaged?run.root:path.resolve("."),env:{...env,TEMP:temp,TMP:temp,LCODEX_DESKTOP_TEST_ROOT:run.root}});
    const page=await waitForFreshDesktop(app, { manualReview: true });
    page.setDefaultTimeout(12000);
    const png=await app.evaluate(async({dialog,BrowserWindow},{dir,tree,wires})=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[dir]});
      dialog.showMessageBox=async()=>({response:1});
      globalThis.trace=[];
      globalThis.fetch=async(url,init)=>{
        if (!url.startsWith("https://api.deepseek.com/") || !init.headers.Authorization.startsWith("Bearer sk-synthetic-")) throw Error("DENIED");
        if(init.method==="GET")return Response.json({data:[{id:"deepseek-flash"}]});
        const body=JSON.parse(init.body);
        if(!body.stream)return Response.json({status:"completed",usage:{input_tokens:900,output_tokens:50},
          output:[{type:"message",role:"assistant",content:[{type:"output_text",text:tree.png?"Operations Pending":"物流看板，三列九张卡片"}]}]});
        globalThis.trace.push({index:init.body.includes("prioritizes possible UI entry points"),pixels:init.body.includes("data:image/")});
        return new Response(wires.shift(),{headers:{"content-type":"text/event-stream"}});
      };
      if(tree.png)return tree.png;
      const win=new BrowserWindow({show:false,width:1280,height:840,useContentSize:true,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,partition:"dispatch-test"}});
      try {
        const html=tree["index.html"].replace(/<link rel="stylesheet"( media="print")? href="([^"]+)">/g,(_,m,n)=>"<style"+(m??"")+">"+tree[n]+"</style>");
        const ready=new Promise(resolve=>win.once("ready-to-show",resolve));
        await win.loadURL("data:text/html;charset=utf-8,"+encodeURIComponent(html));
        await ready;
        return (await win.webContents.capturePage()).toPNG().toString("base64");
      }finally{win.destroy();}
    },{dir,tree:react?{png:fixture.png}:fixture.target,wires});
    const request=async c=>{const r=await page.evaluate(x=>window.lcodex.request(x),c);assert.equal(r.ok,true,r.code);return r.state;};
    const click=name=>page.getByRole("button",{name,exact:true}).click();
    const state=await request({type:"choose-project"}),chatId=state.activeChatId;
    await request({type:"set-key",provider:"deepseek",key:"sk-synthetic-dispatch-desktop"});
    if(packaged)await request({type:"configure-budget",provider:"deepseek",totalMicros:10000000,trialMicros:1000000});
    await request({type:"set-test-command",projectId:state.projects[0].id,command});
    await click("设置");await click("已核对今日价格与上述记录一致");await click("关闭设置");
    await click("图片工作台");await click("截图改代码");
    await page.getByLabel("选择图片文件").setInputFiles({name:"dispatch.png",mimeType:"image/png",buffer:Buffer.from(png,"base64")});
    await click("提取修改要求");await click("转为修改任务草稿");
    await page.waitForFunction(()=>document.querySelector('textarea[aria-label="输入任务"]').value.includes("分区小步修改"));
    await click("发送任务");
    let chat;
    const deadline=Date.now()+85000;
    do{
      await new Promise(r=>setTimeout(r,250));
      chat=(await request({type:"snapshot"})).chats.find(c=>c.id===chatId);
    }while(Date.now()<deadline && ["idle","waiting","running"].includes(chat.execution));
    assert.equal(chat.execution,"ended",chat.error??"not ended");
    assert.equal(chat.baselineExit,1);
    assert.equal(chat.verification,"passed");
    const trace=await app.evaluate(()=>globalThis.trace);
    assert.equal(trace.length,steps.length);
    if(react)assert.ok(chat.tools.some(t=>t.output.includes("FILTER_MISMATCH")));
    assert.ok(trace[0].index && trace.every(s=>!s.pixels));
    assert.deepEqual(chat.changes.map(c=>c.relative).sort(),[...fixture.active].sort());
    for(const f of fixture.active)assert.ok(chat.tools.some(t=>t.output.includes(fixture.initial[f].split("\n")[0])));
    const verifyTree=tree=>{for(const [file,expected] of Object.entries(tree))
      assert.equal(readFileSync(path.join(dir,file),"utf8").replaceAll("\r\n","\n"),expected);};
    verifyTree(fixture.initial);
    assert.ok(chat.changes.every(c=>c.status==="pending"));
    await request({type:"apply",chatId,reviewId:chat.reviewId,files:fixture.active});
    verifyTree(fixture.target);passed=true;
  }finally{await stopAndCloseDesktop(app);if(passed)run.cleanup();}
});
