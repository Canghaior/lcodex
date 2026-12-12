// Opt-in real trials. No writes to the source sample, no model repair by this driver.
import { mkdirSync, readFileSync, writeFileSync, lstatSync } from "node:fs";
import path from "node:path";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { WindowsFileGuard, contentHash } from "../dist/validation/windows-file-guard.js";
import { readKey } from "../dist/validation/read-key.js";
import { Tasks } from "../dist/src/main/engine/tasks.js";
import { AppStore } from "../dist/src/main/storage/store.js";
import { Pricing, localDay } from "../dist/src/main/storage/pricing.js";
import { inspectProject, newChat } from "../dist/src/main/projects/projects.js";
const [id,day,source] = process.argv.slice(2);
const cases = {
  A04: ["我刚刚玩了贪吃蛇，能给我加个功能。达到200分后游戏胜利。且进入下一关。所以你需要添加游戏胜利功能和加一张关卡2的图。", "npm.cmd test; exit $LASTEXITCODE"],
  A07: ["用 Python 标准库实现可直接运行的窗口贪吃蛇游戏，方向控制、计分、碰撞结束和重新开始。入口 main.py，添加不启动图形界面的自动测试。","python.exe -I -B -S -X utf8 -m unittest discover; exit $LASTEXITCODE"],
  calculator: ["从空目录开发一个可直接打开的四则运算网页计算器，处理除零，入口 index.html，逻辑写在 app.js。","node --check app.js; exit $LASTEXITCODE"],
  expenses: ["从空目录开发本地记账网页，新增、删除、算总数并本地保存，入口 index.html，逻辑写在 app.js。","node --check app.js; exit $LASTEXITCODE"],
  files: ["从空目录写用 Python 标准库统计 UTF-8 文本行数、字符数的命令行程序 main.py。添加自动测试。","python.exe -I -B -S -X utf8 -m unittest discover; exit $LASTEXITCODE"],
};
if (!Object.hasOwn(cases,id) || day !== "--live-confirm-price-"+localDay() || process.env.DEEPSEEK_API_KEY) throw Error("LIVE_OPT_IN_REQUIRED");
const run=createRunDirectory("live "+id), root=path.join(run.root,"desktop"), projectPath=path.join(run.root,"sample");
for (const dir of ["","home","temp","profile/roaming","profile/local/Packages"]) mkdirSync(path.join(root,dir),{recursive:true});
mkdirSync(projectPath);
const frozen = new Map();
if (id==="A04") {
  for (const file of ["index.html","game.js","style.css","package.json"]) {
    const target=path.join(source,file);
    if (!lstatSync(target).isFile()) throw Error("SOURCE_REFUSED");
    const bytes=readFileSync(target);
    frozen.set(target,contentHash(bytes));
    writeFileSync(path.join(projectPath,file),bytes,{flag:"wx"});
  }
}
const runtimes=path.resolve(".local/releases/win-unpacked/resources/runtimes");
const shell=path.join(runtimes,"powershell/pwsh.exe"), engine=path.join(runtimes,"codex/bin/codex.exe"), node=path.join(runtimes,"node/node.exe");
const guard=new WindowsFileGuard(shell,root), store=new AppStore(root), pricing=new Pricing(root,true);
const project=await inspectProject(projectPath,guard), chat=newChat(project.id);
chat.mode="write";store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();
const [task,command]=cases[id];
store.setVerificationCommand(project,command,store.verificationSettings(project).revision);
pricing.confirm();
let key="";
const tasks=new Tasks({root,store,guard,engine,node,shell,pricing,provider:"deepseek",credentials:{read:async()=>key},
  ledgerFile:path.resolve(".local/state/p1-budget.jsonl"),budgetScope:"development",notify(){}});
const before=tasks.budget();
if (tasks.budgetError||before.limit!==10||before.perTask!==1||before.pending||before.limit-before.committed<0.25) throw Error("TRIAL_REFUSED");
console.log("TRIAL_READY",path.basename(run.root));
key=await readKey();
const start=Date.now();
try {
  await tasks.start(chat,project,task+" 请实际修改代码。开发试验最多8次请求，合并相关读取，修改前后分别运行配置的验证命令，然后简要说明。",undefined,"standard");
} finally { key=""; }
while(tasks.busy()) await new Promise(resolve=>setTimeout(resolve,300));
const after=tasks.budget();
const record={id,real:true,model:chat.model,elapsed:Date.now()-start,requests:chat.requestContext?.requestOrdinal,
  tools:chat.tools.length,checks:chat.tools.filter(t=>t.title===command).map(t=>t.exitCode),files:chat.changes.map(c=>c.relative),
  status:chat.execution,error:chat.error,verification:chat.verification,estimated:after.estimated-before.estimated,pending:after.pending,
  sourceUnchanged:[...frozen].every(([file,hash])=>contentHash(readFileSync(file))===hash),manualRepairs:0};
tasks.suspendReviews();
writeFileSync(path.join(run.root,"evidence.json"),JSON.stringify(record),{flag:"wx"});
console.log(JSON.stringify(record));
if (chat.execution!=="ended"||!record.sourceUnchanged||record.pending) process.exitCode=1;
