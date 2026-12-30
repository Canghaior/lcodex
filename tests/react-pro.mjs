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
import {inspectedSources,repairEvidence} from "./repair-evidence.mjs";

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

async function transport(f,pages,controls){
  const simulatedText=controls?controls.labels.join(", "):"Operations, Pending, sidebar 216px #17364d";
  const {responseFor}=await import("./plan-c-fixtures.mjs");
  const exec=(id,cmd)=>({type:"function_call",name:"exec_command",id,call_id:"tool-"+id,status:"completed",arguments:JSON.stringify({cmd})});
  const lines=(text,prefix)=>text.trimEnd().split("\n").map(s=>prefix+s).join("\n");
  const patch=(id,names)=>({type:"custom_tool_call",name:"apply_patch",id,call_id:"tool-"+id,status:"completed",
    input:["*** Begin Patch",...names.flatMap(n=>["*** Update File: "+n,"@@",lines(f.initial[n],"-"),lines(f.target[n],"+")]),"*** End Patch"].join("\n")});
  // Five files in four read calls, without expanding the gateway batch cap.
  const steps=[exec("baseline",command),["src/main.tsx,"+route,f.view,f.logic,f.style].map((n,i)=>exec("read"+i,"Get-Content "+n)),
    patch("first",[f.view??f.style]),exec("check",command),patch("repair",[f.style,f.logic]),exec("verify",command),
    {type:"message",id:"done",role:"assistant",status:"completed",content:[{type:"output_text",text:"Pending filter verified.",annotations:[]}]}];
  if(pages){
    const minimal=(id,logicLines,css)=>{
      const tool=patch(id,[f.style]);
      const before=f.initial[f.logic].split("\n"),after=f.target[f.logic].split("\n");
      const changes=before.flatMap((line,i)=>line!==after[i] && logicLines.test(line)?["@@","-"+line,"+"+after[i]]:[]);
      tool.input=["*** Begin Patch","*** Update File: "+f.logic,...changes,
        ...(css?tool.input.split("\n").slice(1,-1):[]),"*** End Patch"].join("\n");
      return tool;
    };
    steps.splice(1,4,[f.logic,f.style].map((n,i)=>exec("read"+i,"Get-Content "+n)),
      minimal("appearance",/Label:/,true),exec("check",command),minimal("repair",/selected \+ 2/,false));
  }
  let calls=0;
  return async(url,init)=>{
    check(url.startsWith("https://api.deepseek.com/")&&init.headers.Authorization.startsWith("Bearer sk-synthetic-"),"MOCK_ONLY");
    if(init.method==="GET")return Response.json({data:[{id:"deepseek-flash"}]});
    const body=JSON.parse(init.body);
    if(!body.stream){
      check(body.model==="deepseek-flash" && init.body.includes("data:image/png"),"PRO_VISION_MISSING");
      return Response.json({status:"completed",usage:{input_tokens:980,output_tokens:40},
        output:[{type:"message",role:"assistant",content:[{type:"output_text",text:simulatedText}]}]});
    }
    check(body.model==="deepseek-flash" && body.reasoning.effort==="high" && body.max_output_tokens===(calls===6?4096:8192) &&
      !init.body.includes("data:image/") && init.body.includes(simulatedText),"PRO_PROTOCOL");
    if(!pages && calls===2)check(init.body.includes("current.startsWith") && init.body.includes("@app/"+f.view.slice(4,-4)+".js"),"PRO_ROUTE_MISSING");
    if(calls===4)check(init.body.includes(pages?"NEXT_OFFSET":"FILTER_MISMATCH"),"PRO_FEEDBACK_MISSING");
    if(pages && calls===4){
      const failure=body.input.filter(item=>item.type==="function_call_output").at(-1)?.output;
      const line=f.initial[f.logic].split("\n").find(s=>s.includes("selected + 2 : undefined"));
      check(line && failure?.includes(JSON.stringify(line)) && !failure.includes("LABELS at "),"PRO_FAILURE_INDENT");
    }
    const next=steps[calls++];
    check(next,"PRO_EXTRA_REQUEST");
    return responseFor(next,calls);
  };
}

export async function proTrial({root,projectPath,guard,runtime,pricing,credentials,ledgerFile,developmentStart,local,pages,autonomous,blind}){
  const publicPages=pages?await import("./public-pages.mjs"):undefined;
  const f=pages?publicPages.pagesCase(blind):routedConsole();
  if(!pages){
  const test=`import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {pick} from "./${f.logic}";
const ui=readFileSync("${f.view}","utf8");
assert.match(ui,/>Pending<\\/button>/,"BUTTON_MISMATCH");
for(const status of ["Paid","Pending","Refunded"])assert.equal(pick(["","",status]),status==="Pending","FILTER_MISMATCH "+status);
`;
  f.initial["order.test.mjs"]=f.target["order.test.mjs"]=test;
  }
  writeTree(projectPath,f.initial);
  // The parent cleans the isolated profile once the mock Electron child exits.
  const report=path.resolve(local?root:".local/reports","flash-"+randomUUID());
  mkdirSync(report);
  const oracle=pages?await publicPages.pagesOracle(f,local?undefined:report,local && blind):await reactOracle(f,report);
  const store=new AppStore(root),project=await inspectProject(projectPath,guard),chat=newChat(project.id,"deepseek");
  store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();
  store.setVerificationCommand(project,command,store.verificationSettings(project).revision);
  const run=prepareDesktopMedia({type:"media-run",mode:"code",provider:"deepseek",chatId:chat.id,
    png:oracle.reference.image.toPNG().toString("base64"),
    prompt:pages?"识别表格下方分页的前后两个英文按钮文字，选中页背景和圆角。只改分页组件和基本主题，修复翻页。":
      "按截图调整 /orders/182 的 React 看板主标题、订单筛选按钮及侧栏宽度和背景色。主内容与侧栏对齐，按钮实际筛选对应订单。保留其他路由、窄屏、数据、测试与归档文件。"});
  const realFetch=globalThis.fetch;
  if(local && blind){
    const {readControls,simulateControls}=await import("./blind-control-input.mjs");
    const controls=readControls(oracle.reference.image);
    const {initial,logic,style}=f;
    globalThis.fetch=await transport(simulateControls({initial,logic,style},controls),pages,controls);
  }else if(local)globalThis.fetch=await transport(f,pages);
  const tasks=new Tasks({...runtime,root,store,guard,pricing,ledgerFile,scriptDirectory:runtime.guard,developmentStart,
    provider:"deepseek",budgetScope:"development",credentials:local?{read:async()=>"sk-synthetic-pro-local"}:credentials,notify(){}});
  const read=async()=>Object.fromEntries((await guard.capture(projectPath)).files.map(file=>
    [file.relative,Buffer.from(file.base64,"base64").toString("utf8").replaceAll("\r\n","\n")]));
  try {
    await store.hold(chat.id,()=>tasks.runMedia(chat,run,()=>{throw Error("PRO_NO_IMAGE_OUTPUT");}));
    const observation=chat.messages.at(-1);
    check(observation?.media?.mode==="code" && !observation.text.includes("仅保留本机测量"),"PRO_MISSING_VISION");
    if(blind){
      const color=observation.media.measurements?.includes("#176f85"),arc=observation.media.measurements?.includes("#176f85 R≈14");
      const labels=["Earlier","Later"].every(s=>observation.text.includes(s));
      const shared=observation.media.measurements?.includes("统一按外沿 R≈14 px");
      log({blind:true,color,arc,labels,shared});
      check(color && arc && labels,"PRO_BLIND_VISION");
    }
    const prompt=screenshotDraft(autonomous?"自行分析这个项目，按截图调整分页默认按钮文字、主题中的选中色和圆角，并修复下一页跳页的问题。"+
      (blind?"所有分页按钮共用截图中选中页的圆角，沿用原来的共享规则，不加单独覆盖。":"")+
      "修改前后运行指定测试，失败则修复复测。只做最小修改，保留格式、可访问性和其他行为，禁止修改测试。":
      pages?"限七次请求，严格按次序完成。第1次执行指定测试。第2次同一批读测试、主题，用 Select-String 在分页组件中只查匹配 Label: 的行，带前后各一行上下文，不读完整组件。第3次一个补丁只替换两个默认可见文案和两个主题值。第4次执行指定测试。第5次依据失败输出所附方法直接补丁修复翻页，不再读取。第6次执行指定测试。第7次纯文字总结。保留其他代码、引号、属性和可访问性文字，不改测试。":
      "最多七次编程请求。第一次执行指定测试。第二次合并读取组件、筛选逻辑和主题（文件名见测试和路由），避免读取全项目。只替换标题、筛选按钮和条件中的文字常量、侧栏宽度、偏移和背景值，保留默认显示全部订单、所有其他样式和原格式。不要改公共样式。改后执行指定测试，失败则修复复测。",chat.messages.at(-2).text,observation.text,observation.media.measurements);
    chat.mode="write";store.save();
    await tasks.start(chat,project,prompt,undefined,"standard");
    while(tasks.busy())await new Promise(r=>setTimeout(r,200));
    const {checks,reads,edits,repair,verified}=repairEvidence(chat.tools,command);
    const names=f.changed??[f.view,f.logic,f.style];
    const inspected=inspectedSources(chat.tools,command,f.initial,names);
    log({local,stage:"flash-code",execution:chat.execution,error:chat.error,checks,reads,inspected,edits,repair,requests:chat.requestContext?.requestOrdinal,verification:chat.verification,
      batchRetry:!!chat.stats?.replannedBatch,patchRetry:!!chat.stats?.replannedPatch,reducedReads:!!chat.stats?.reducedReads});
    check(chat.execution==="ended" && chat.baselineExit===1 && verified && chat.verification==="passed" && !tasks.budget().pending,"PRO_CHECK_FAILED");
    check(inspected>0,"PRO_INSPECTION_MISSING");
    check(equal(await read(),f.initial) && chat.changes.length===names.length && names.every(n=>chat.changes.some(c=>c.relative===n &&
      c.status==="pending" && c.after?.replaceAll("\r\n","\n")===f.target[n])),"PRO_REVIEW_REFUSED");
    await tasks.apply(chat,project,chat.reviewId,names);
    const actual=await read();
    check(equal(actual,f.target),"PRO_TARGET_REFUSED");
    const grade=await oracle.test(actual,"after");
    check(grade.behavior && grade.visual,"PRO_ORACLE_FAILED");
    log({local,verified:true,report:path.basename(report),applied:names.length});
  }finally{globalThis.fetch=realFetch;await tasks.stopAll();}
}
