// A separate read-only Flash chat observes synthetic test counters only.
// One development experiment spans all four cold loads and all HTTP attempts.
import {readPrivate,writePrivate} from "../dist/validation/private-files.js";
import {existsSync,readFileSync,writeFileSync,realpathSync,lstatSync} from "node:fs";
import path from "node:path";
import {Tasks} from "../dist/src/main/engine/tasks.js";
import {AppStore} from "../dist/src/main/storage/store.js";
import {Pricing} from "../dist/src/main/storage/pricing.js";
import {inspectProject,newChat} from "../dist/src/main/projects/projects.js";
import {BudgetLedger} from "../dist/validation/budget.js";
const check=(ok,code)=>{if(!ok)throw Error(code);};
export async function createMonitor({root,guard,projectPath,runtime,ledgerFile,credentials,fetchImpl}){
  function meter(){
    const ledger=new BudgetLedger(ledgerFile,"development","CNY");
    try{
      const {requests,committedMicros,pending,overrun}=ledger.summary();
      const limits=ledger.limits();
      check(!pending && !overrun && !ledger.amountUncapped() && limits.trialMicros<=1000000 &&
        limits.requestsPerTrial===8 && limits.totalMicros<=30000000,"MONITOR_BUDGET");
      return {identity:ledger.identity(),requests,committedMicros};
    }finally{ledger.close();}
  }
  const state="monitor.json";
  const saved=existsSync(path.join(root,state))?JSON.parse(readPrivate(root,state,4096)):undefined;
  const start=saved?.start??meter(),file=path.join(projectPath,"status.js"),cmd="Get-Content -Raw status.js";
  const pricing=new Pricing(root,false,"deepseek");
  let previous=saved?.previous??"// no observations\n",index=saved?.index??0,chatId=saved?.chatId;
  check(realpathSync.native(root)===root && realpathSync.native(projectPath)===projectPath,"MONITOR_PATH");
  if(!saved){
    pricing.confirm();
    writeFileSync(file,previous,{flag:"wx"});
    const setup=new AppStore(root),project=await inspectProject(projectPath,guard),chat=newChat(project.id,"deepseek");
    chat.mode="read";setup.projects.push(project);setup.chats.push(chat);setup.activeChatId=chat.id;setup.save();
    setup.setVerificationCommand(project,cmd,setup.verificationSettings(project).revision);
    chatId=chat.id;
  }
  return async ({turns,requests,recoveries})=>{
    check([1,21,41,61][index]===turns && [requests,recoveries].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=500),"MONITOR_SEQUENCE");
    const before=meter();
    check(before.identity===start.identity && before.requests-start.requests===index*2,"MONITOR_LEDGER_DRIFT");
    check(realpathSync.native(file)===file && lstatSync(file).nlink===1 && readFileSync(file,"utf8")===previous,"MONITOR_CONFLICT");
    previous="module.exports = "+JSON.stringify({turns,requests,recoveries})+";\n";
    writeFileSync(file,previous);
    const store=new AppStore(root),current=store.chat(chatId),selected=store.projects[0];
    check(current.mode==="read" && selected.path===projectPath && store.verificationSettings(selected).command===cmd && current.execution===(index?"ended":"idle"),"MONITOR_REOPEN");
    const tasks=new Tasks({...runtime,root,store,guard,pricing,ledgerFile,scriptDirectory:runtime.guard,developmentStart:start,
      provider:"deepseek",budgetScope:"development",credentials,fetchImpl,notify(){}});
    try{
      const offset=current.tools.length;
      await tasks.start(current,selected,"分析本轮最新压力测试计数。只运行一次指定验证命令 Get-Content -Raw status.js 读取快照，不运行其他工具。只输出一行 JSON 数组 [turns,requests,recoveries]，三个值均为本轮文件中的整数，不使用历史值。",undefined,"standard");
      while(tasks.busy())await new Promise(r=>setTimeout(r,200));
      const tools=current.tools.slice(offset),last=current.messages.at(-1);
      const after=meter();
      check(current.execution==="ended" && !current.changes.length && current.verification==="passed" &&
        tools.length===1 && tools[0].title===cmd && tools[0].exitCode===0 && tools[0].output.includes(previous.trim()) &&
        readFileSync(file,"utf8")===previous,"MONITOR_TOOL");
      check(last?.role==="assistant" && last.text.replace(/\s/g,"")===JSON.stringify([turns,requests,recoveries]),"MONITOR_STALE_READ");
      index++;
      check(after.requests-start.requests===index*2 && after.committedMicros-start.committedMicros<=1000000,"MONITOR_METER");
      writePrivate(root,state,JSON.stringify({start,index,previous,chatId}));
      const receipt={observations:index,flashRequests:index*2,flashMicros:after.committedMicros-start.committedMicros};
      console.log(JSON.stringify({observed:turns,...receipt}));
      return receipt;
    }finally{await tasks.stopAll();}
  };
}
