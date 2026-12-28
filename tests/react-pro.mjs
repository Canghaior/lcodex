// Opt-in end-to-end acceptance on generated TSX. The real branch never
// imports response fixtures. Never run arbitrary proposed code outside MXC.
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { isDeepStrictEqual as equal } from "node:util";
import { Tasks } from "../dist/src/main/engine/tasks.js";
import { AppStore } from "../dist/src/main/storage/store.js";
import { inspectProject,newChat } from "../dist/src/main/projects/projects.js";
import { prepareDesktopMedia } from "../dist/src/main/media/library.js";
import { screenshotDraft } from "../dist/src/shared/media.js";
import { createConsole } from "./react-fixture.mjs";
import { writeTree } from "./dispatch-fixture.mjs";
import { reactOracle } from "./react-acceptance.mjs";

const check=(ok,code)=>{if(!ok)throw Error(code);};
const log=data=>console.log(JSON.stringify(data));
const command="node --test order.test.mjs; exit $LASTEXITCODE";
const route="src/pages/orders/index.tsx";

function routedConsole(){
  const f=createConsole();
  for(const tree of [f.initial,f.target]){
    tree["tsconfig.json"]=JSON.stringify({compilerOptions:{paths:{"@app/*":["./src/*"]}}});
    tree["vite.config.ts"]='import {fileURLToPath} from "node:url";\nexport default {resolve:{alias:{"@app":fileURLToPath(new URL("./src",import.meta.url))}}};\n';
    tree["src/main.tsx"]=[
      'import React,{Suspense,lazy} from "react";',
      'import {createRoot} from "react-dom/client";',
      'import "./base.css";',
      'const current=location.hash.slice(1)||"/orders/182";',
      'const Page=lazy(()=>current.startsWith("/orders/")?import("@app/pages/orders/index.js"):import("./legacy.js"));',
      'createRoot(document.getElementById("root")!).render(<Suspense fallback={null}><Page/></Suspense>);',""
    ].join("\n");
    tree[route]='import "@app/'+f.style.slice(4)+'";\nexport {default} from "@app/'+f.view.slice(4,-4)+'.js";\n';
    tree["src/legacy.tsx"]='import React from "react";\nexport default function Old(){return <h1>Operations archive</h1>}\n';
  }
  return f;
}

async function transport(f){
  const {responseFor}=await import("./plan-c-fixtures.mjs");
  const exec=(id,cmd)=>({type:"function_call",name:"exec_command",id,call_id:"tool-"+id,status:"completed",arguments:JSON.stringify({cmd})});
  const lines=(text,prefix)=>text.trimEnd().split("\n").map(s=>prefix+s).join("\n");
  const patch=(id,names)=>({type:"custom_tool_call",name:"apply_patch",id,call_id:"tool-"+id,status:"completed",
    input:["*** Begin Patch",...names.flatMap(n=>["*** Update File: "+n,"@@",lines(f.initial[n],"-"),lines(f.target[n],"+")]),"*** End Patch"].join("\n")});
  // Five files in four read calls, without expanding the gateway batch cap.
  const steps=[exec("baseline",command),["src/main.tsx,"+route,f.view,f.logic,f.style].map((n,i)=>exec("read"+i,"Get-Content "+n)),
    patch("first",[f.view]),exec("check",command),patch("repair",[f.style,f.logic]),exec("verify",command),
    {type:"message",id:"done",role:"assistant",status:"completed",content:[{type:"output_text",text:"Pending filter verified.",annotations:[]}]}];
  let calls=0;
  return async(url,init)=>{
    check(url.startsWith("https://api.deepseek.com/")&&init.headers.Authorization.startsWith("Bearer sk-synthetic-"),"MOCK_ONLY");
    if(init.method==="GET")return Response.json({data:[{id:"deepseek-flash"}]});
    const body=JSON.parse(init.body);
    if(!body.stream){
      check(body.model==="deepseek-flash" && init.body.includes("data:image/png"),"PRO_VISION_MISSING");
      return Response.json({status:"completed",usage:{input_tokens:980,output_tokens:40},
        output:[{type:"message",role:"assistant",content:[{type:"output_text",text:"Operations, Pending, sidebar 216px #17364d"}]}]});
    }
    check(body.model==="deepseek-v4-pro" && body.reasoning.effort==="high" && body.max_output_tokens===8192 &&
      !init.body.includes("data:image/") && init.body.includes("Operations"),"PRO_PROTOCOL");
    if(calls===2)check(init.body.includes("current.startsWith") && init.body.includes("@app/"+f.view.slice(4,-4)+".js"),"PRO_ROUTE_MISSING");
    if(calls===4)check(init.body.includes("FILTER_MISMATCH"),"PRO_FEEDBACK_MISSING");
    const next=steps[calls++];
    check(next,"PRO_EXTRA_REQUEST");
    return responseFor(next,calls);
  };
}

export async function proTrial({root,projectPath,guard,runtime,pricing,credentials,ledgerFile,developmentStart,local}){
  const f=routedConsole();
  const test=`import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {pick} from "./${f.logic}";
const ui=readFileSync("${f.view}","utf8");
assert.match(ui,/>Pending<\\/button>/,"BUTTON_MISMATCH");
for(const status of ["Paid","Pending","Refunded"])assert.equal(pick(["","",status]),status==="Pending","FILTER_MISMATCH "+status);
`;
  f.initial["order.test.mjs"]=f.target["order.test.mjs"]=test;
  writeTree(projectPath,f.initial);
  const report=path.resolve(".local/reports","pro-"+randomUUID());
  mkdirSync(report);
  const oracle=await reactOracle(f,report);
  const store=new AppStore(root),project=await inspectProject(projectPath,guard),chat=newChat(project.id,"deepseek");
  store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();
  store.setVerificationCommand(project,command,store.verificationSettings(project).revision);
  const run=prepareDesktopMedia({type:"media-run",mode:"code",provider:"deepseek",chatId:chat.id,
    png:oracle.reference.image.toPNG().toString("base64"),
    prompt:"按截图调整 /orders/182 的 React 看板主标题、订单筛选按钮及侧栏宽度和背景色。主内容与侧栏对齐，按钮实际筛选对应订单。保留其他路由、窄屏、数据、测试与归档文件。"});
  const realFetch=globalThis.fetch;
  if(local)globalThis.fetch=await transport(f);
  const tasks=new Tasks({...runtime,root,store,guard,pricing,ledgerFile,scriptDirectory:runtime.guard,developmentStart,
    provider:"deepseek",budgetScope:"development",credentials:local?{read:async()=>"sk-synthetic-pro-local"}:credentials,notify(){}});
  const read=async()=>Object.fromEntries((await guard.capture(projectPath)).files.map(file=>
    [file.relative,Buffer.from(file.base64,"base64").toString("utf8").replaceAll("\r\n","\n")]));
  try {
    await store.hold(chat.id,()=>tasks.runMedia(chat,run,()=>{throw Error("PRO_NO_IMAGE_OUTPUT");}));
    const observation=chat.messages.at(-1);
    check(observation?.media?.mode==="code" && !observation.text.includes("仅保留本机测量"),"PRO_MISSING_VISION");
    const prompt=screenshotDraft("最多七次编程请求，合并读取，修改前后执行配置命令。",chat.messages.at(-2).text,observation.text,observation.media.measurements);
    chat.mode="write";store.save();
    await tasks.start(chat,project,prompt,undefined,"standard");
    while(tasks.busy())await new Promise(r=>setTimeout(r,200));
    const checks=chat.tools.filter(t=>t.title===command).map(t=>t.exitCode);
    log({local,stage:"pro",execution:chat.execution,error:chat.error,checks,requests:chat.requestContext?.requestOrdinal,verification:chat.verification});
    check(chat.execution==="ended" && chat.baselineExit===1 && chat.verification==="passed" && !tasks.budget().pending,"PRO_CHECK_FAILED");
    const names=[f.view,f.logic,f.style];
    check(equal(await read(),f.initial) && chat.changes.length===3 && names.every(n=>chat.changes.some(c=>c.relative===n &&
      c.status==="pending" && c.after?.replaceAll("\r\n","\n")===f.target[n])),"PRO_REVIEW_REFUSED");
    await tasks.apply(chat,project,chat.reviewId,names);
    const actual=await read();
    check(equal(actual,f.target),"PRO_TARGET_REFUSED");
    const grade=await oracle.test(actual,"after");
    check(grade.behavior && grade.visual,"PRO_ORACLE_FAILED");
    log({local,verified:true,report:path.basename(report),applied:names.length});
  }finally{globalThis.fetch=realFetch;await tasks.stopAll();}
}
