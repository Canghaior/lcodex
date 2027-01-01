// Explicit live acceptance only. Never part of node --test. No user files.
import { app, BrowserWindow, nativeImage, session } from "electron";
import path from "node:path";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { Credentials } from "../dist/src/main/storage/credentials.js";
import { localDay, Pricing } from "../dist/src/main/storage/pricing.js";
import { BudgetLedger, DEVELOPMENT_CEILING } from "../dist/validation/budget.js";
import { WindowsFileGuard } from "../dist/validation/windows-file-guard.js";
import { runtimePaths, verifyRuntime } from "../dist/src/main/runtime.js";
import { Tasks } from "../dist/src/main/engine/tasks.js";
import { AppStore } from "../dist/src/main/storage/store.js";
import { inspectProject, newChat } from "../dist/src/main/projects/projects.js";
import { savePicture, loadPicture, prepareDesktopMedia } from "../dist/src/main/media/library.js";
import { checkMediaAccess } from "../dist/src/main/media/request.js";
import { screenshotDraft } from "../dist/src/shared/media.js";

const [requested = "", optIn] = process.argv.slice(2);
const deepseek = requested.startsWith("deepseek-");
const action = deepseek ? requested.slice("deepseek-".length) : requested;
const pages=deepseek && ["pages-pro","pages-pro-local","pages-auto","pages-blind","pages-blind-local"].includes(action);
const pro = pages || deepseek && ["react-pro","react-pro-local"].includes(action);
const react = pro || deepseek && ["react","react-local"].includes(action);
const upstream=deepseek && ["ccount","longest-streak","space-separated-tokens","fast-deep-equal","dequal","picomatch","repair-drill","semver","js-yaml","lodash-arrays","lodash-numeric","lodash-stats","lodash-order","xmlbuilder"].includes(action);
const endurance=deepseek && action==="endurance";
const dispatch = endurance || react || upstream || deepseek && ["dispatch","dispatch-local"].includes(action);
const flow = deepseek && ["dashboard-flow","dashboard-flow-local"].includes(action);
const dashboard = flow || deepseek && ["dashboard","dashboard-fixture","dashboard-local","dashboard-regions"].includes(action);
if (dashboard || dispatch) app.commandLine.appendSwitch("force-device-scale-factor","1");
// Windows can clamp the initial hidden mobile viewport to the work area.
// Restore the React fixture's requested content size before its first load.
if (react && !pages) app.on("browser-window-created", (_event, win) => {
  if (win.isVisible() || win.webContents.session !== session.fromPartition("orbit-tests")) return;
  const [width, height] = win.getContentSize();
  if (width === 390 && height < 1440) win.setContentSize(390, 1440);
});
const provider = deepseek ? "deepseek" : "openai";
const profile = deepseek ? path.join(app.getPath("appData"),"lcodex") : path.resolve(".local/desktop");
const ledgerFile = deepseek ? path.resolve(".local/state/p1-budget.jsonl") : path.join(profile,"openai-usage-usd.jsonl");
const budgetScope = deepseek ? "development" : "personal";
const check = (ok, code) => { if (!ok) throw Error(code); };
const log = record => console.log(JSON.stringify(record));
const credentials = new Credentials(profile, provider);
const prompts = {
  view: "What color is the square? Reply with a single English color name.",
  generate: "Minimal flat design. One large solid bright blue square centered on a pure white background. No text or shadow.",
  edit: "Change the blue square to a solid bright red square. Keep the position, size, and white background. No text.",
  code: "识别居中方块的颜色，只描述这一项。仅修改 index.html 中方块的 background 颜色值为截图中的 CSS 英文颜色名，其他字符不变。修改前后运行配置的验证命令。"
};
const original = '<body style="display:grid;place-items:center;margin:0"><div style="width:256px;height:256px;background:gray"></div></body>\n';
const target = original.replace("gray","blue");
const verify = "if ((Get-Content -Raw index.html) -match 'background:blue') { exit 0 } else { exit 1 }";

function balance() {
  const ledger = new BudgetLedger(ledgerFile, budgetScope, deepseek ? "CNY" : "USD");
  try {
    const b = ledger.summary(), limits = ledger.limits();
    check(!ledger.amountUncapped() && limits.totalMicros <= (deepseek?DEVELOPMENT_CEILING:5000000) &&
      (!deepseek || limits.trialMicros<=1000000) && limits.requestsPerTrial <= 8, "LIVE_LIMIT_REQUIRED");
    log({provider,requests:b.requests,committedMicros:b.committedMicros,pending:b.pending,unknownMicros:b.unknownMicros,ceiling:limits.totalMicros});
    // Historical supervisor-accounted unknowns already consume their full reservation.
    check(!b.pending && (deepseek || !b.unknownMicros) && !b.overrun, "LIVE_RECONCILE_REQUIRED");
  } finally { ledger.close(); }
}

function verifyColor(bytes, red) {
  const image = nativeImage.createFromBuffer(bytes);
  const {width,height} = image.getSize();
  const bitmap = image.toBitmap();
  check(width > 0 && height > 0 && bitmap.length === width*height*4, "LIVE_IMAGE_INVALID");
  // Native Windows bitmap pixels are BGRA. Sample the center and a white margin.
  const pixel = (x,y) => bitmap.subarray((y*width+x)*4,(y*width+x)*4+3);
  const [b,g,r] = pixel(Math.floor(width/2),Math.floor(height/2));
  check((red ? r-Math.max(g,b) : b-Math.max(g,r)) > 60 && pixel(5,5).every(v=>v>200), "LIVE_IMAGE_COLOR");
}

async function screenshot() {
  const window = new BrowserWindow({show:false,width:512,height:512,useContentSize:true,
    webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,partition:"media-fixture"}});
  try {
    await window.loadURL("data:text/html;charset=utf-8,"+encodeURIComponent(target));
    const bytes = (await window.webContents.capturePage()).toPNG();
    verifyColor(bytes,false);
    return bytes.toString("base64");
  } finally { window.destroy(); }
}

async function trial(dir, root) {
  const projectPath = path.join(dir,"sample"), source = path.join(projectPath,"index.html");
  mkdirSync(projectPath,{recursive:true});
  const fixture = dashboard && await import("./vision-dashboard.mjs");
  if(!dispatch) writeFileSync(source,flow?fixture.page(fixture.initial):original,{flag:"wx"});
  const runtime = runtimePaths(path.resolve("."),process.resourcesPath,false,app.getPath("home"));
  const ready = await verifyRuntime(runtime,process.resourcesPath,false);
  check(ready.engine && ready.node && ready.shell,"LIVE_RUNTIME_INVALID");
  const guard = new WindowsFileGuard(runtime.shell,root,runtime.guard);
  if(dispatch) {
    const local=action.endsWith("-local");
    if(!local && (pro || upstream || endurance)){
      // Check actual outbound requests, even if a stale dist directory was
      // used to launch the driver. Never print prompts, headers or responses.
      const transport=globalThis.fetch;
      let count=0;
      globalThis.fetch=async(url,init)=>{
        if(init?.method==="GET" && url==="https://api.deepseek.com/models")return transport(url,init);
        check(init?.method==="POST" && url==="https://api.deepseek.com/responses" &&
          typeof init.body==="string","FLASH_ENDPOINT_REQUIRED");
        const body=JSON.parse(init.body);
        const vision=pro && !count && init.body.includes("data:image/png");
        check(body.model==="deepseek-flash" && body.reasoning?.effort===(vision?"none":"high"),"FLASH_REQUIRED");
        check(++count<=(endurance?2:8),"FLASH_LIMIT");
        log({model:body.model,effort:body.reasoning.effort,ordinal:count});
        return transport(url,init);
      };
    }
    const journal=local?path.join(root,"mock.jsonl"):ledgerFile;
    if(local) BudgetLedger.initialize(journal);
    if(endurance){
      const {createMonitor}=await import("./endurance-monitor.mjs");
      const monitor=await createMonitor({root,guard,projectPath,runtime,ledgerFile:journal,credentials});
      const [turns,requests,recoveries]=process.argv.slice(5).map(Number);
      return monitor({turns,requests,recoveries});
    }
    if(upstream){
      const {upstreamTrial}=await import("./upstream-modules.mjs");
      const pricing=new Pricing(root,false,"deepseek");
      pricing.confirm();
      const staged=action==="repair-drill";
      return upstreamTrial({name:staged?"fast-deep-equal":action,staged,root,projectPath,guard,runtime,pricing,credentials,ledgerFile:journal});
    }
    if(pro){
      const {proPreflight}=await import("./react-pro-budget.mjs");
      const developmentStart=proPreflight(journal);
      const pricing=new Pricing(root,false,"deepseek");
      pricing.confirm();
      const {proTrial}=await import("./react-pro.mjs");
      const blind=action.startsWith("pages-blind");
      return proTrial({root,projectPath,guard,runtime,pricing,credentials,ledgerFile:journal,developmentStart,local,pages,blind,autonomous:blind||action==="pages-auto"});
    }
    const dispatchTrial=react ? (await import("./react-agent.mjs")).reactTrial : (await import("./dispatch-agent.mjs")).dispatchTrial;
    const ledger=new BudgetLedger(journal,"development","CNY");
    try {
      const pricing=new Pricing(root,false,"deepseek");
      pricing.confirm();
      await dispatchTrial({root,guard,projectPath,ledger,pricing,local,
        key:local?"sk-synthetic-dispatch-acceptance":await credentials.read()});
    } finally { ledger.close(); }
    return;
  }
  const project = await inspectProject(projectPath,guard), chat = newChat(project.id,provider);
  const store = new AppStore(root), pricing = new Pricing(root,false,provider);
  store.projects.push(project); store.chats.push(chat); store.activeChatId = chat.id; store.save();
  store.setVerificationCommand(project,verify,store.verificationSettings(project).revision);
  const bench = dashboard && await import("./vision-benchmark.mjs");
  const reference = dashboard && await bench.render(fixture.goal,fixture.sizes[0]);
  if(flow) {
    const {dashboardFlow}=await import("./dashboard-flow.mjs");
    const local=action==="dashboard-flow-local";
    const journal=local?path.join(root,"mock.jsonl"):ledgerFile;
    if(local) BudgetLedger.initialize(journal);
    const ledger=new BudgetLedger(journal,"development","CNY");
    try {
      pricing.confirm();
      await dashboardFlow({reference,root,guard,projectPath,ledger,pricing,local,
        key:local?"sk-synthetic-dashboard-acceptance":await credentials.read()});
    } finally { ledger.close(); }
    return;
  }
  const png = dashboard ? reference.image.toPNG().toString("base64") : await screenshot();
  const prepare = mode => prepareDesktopMedia({type:"media-run",provider,chatId:chat.id,mode,prompt:dashboard?bench.question:prompts[mode],png:mode==="generate"?"":png});
  if(action==="dashboard-fixture"){
    log({measurements:prepare("code").measurements});
    check(await bench.score(fixture.goal,reference),"FIXTURE_RENDER_MISMATCH");
    return;
  }
  if(action==="dashboard-local") {
    const tokens=bench.measuredTheme(reference.pixels,...fixture.sizes[0]);
    log({source:"offline",tokens});
    check(await bench.regionalScore(reference,fixture.goal),"LOCAL_DASHBOARD_THRESHOLD");
    const alternate=await bench.render(fixture.alternate,fixture.sizes[0]);
    const other=bench.measuredTheme(alternate.pixels,...fixture.sizes[0]);
    log({source:"offline alternate",tokens:other});
    check(await bench.regionalScore(alternate,fixture.alternate),"LOCAL_ALTERNATE_THRESHOLD");
    return;
  }
  if (action === "fixture") {
    for (const mode of (deepseek?["view","code"]:Object.keys(prompts))) check(prepare(mode).reserve>0,"LIVE_FIXTURE_INVALID");
    log({synthetic:true,network:false});
    return;
  }
  pricing.confirm();
  if (dashboard && action==="dashboard-regions") {
    const ledger=new BudgetLedger(ledgerFile,"development","CNY");
    try {
      check(await bench.regionalScore(reference,fixture.goal,{ledger,key:await credentials.read(),pricing}),"LIVE_REGIONS_UNFINISHED");
    } finally { ledger.close(); }
    return;
  }
  const tasks = new Tasks({...runtime,scriptDirectory:runtime.guard,root,guard,store,pricing,credentials,
    provider,ledgerFile,budgetScope,...(deepseek?{developmentOutputCap:1536}:{}),notify(){}});
  const run = prepare(dashboard ? "code" : action);
  const id = await store.hold(chat.id,()=>tasks.runMedia(chat,run,(id,bytes)=>savePicture(root,chat.id,id,bytes)));
  const reply = chat.messages.at(-1);
  check(reply.id===id && reply.media?.mode===run.mode,"LIVE_MEDIA_RECORD");
  log({action,estimatedMicros:reply.media.micros});
  if (dashboard) {
    check(!reply.text.includes("仅保留本机测量"),"LIVE_FLASH_INCOMPLETE");
    const ledger=new BudgetLedger(ledgerFile,budgetScope,"CNY");
    let tokens;
    try { tokens=await bench.reconstruct(reply.text,ledger,await credentials.read(),reply.media.measurements); }
    finally { ledger.close(); }
    check(await bench.score(tokens,reference),"LIVE_DASHBOARD_THRESHOLD");
    return;
  }
  if (!run.vision) {
    verifyColor(loadPicture(root,chat,id),action==="edit");
    return;
  }
  check(/蓝|\bblue\b/i.test(reply.text),"LIVE_VISION_COLOR");
  if (action !== "code") return;
  const draft = screenshotDraft("",chat.messages.at(-2).text,reply.text,reply.media.measurements);
  chat.mode="write"; store.save();
  try {
    await tasks.start(chat,project,draft);
    while (tasks.busy()) await new Promise(resolve=>setTimeout(resolve,250));
    log({execution:chat.execution,baseline:chat.baselineExit,verification:chat.verification,requests:chat.requestContext?.requestOrdinal,
      error:/^[A-Z_0-9]+$/.test(chat.error??"")?chat.error:undefined,changes:chat.changes.length});
    check(readFileSync(source,"utf8")===original,"LIVE_ORIGINAL_CHANGED");
    check(chat.execution==="ended" && chat.baselineExit===1 && chat.verification==="passed","LIVE_VERIFICATION_FAILED");
    const [change] = chat.changes;
    check(chat.changes.length===1 && change.relative==="index.html" && change.status==="pending" &&
      change.after.replaceAll("\r\n","\n")===target,"LIVE_DIFF_UNEXPECTED");
    await tasks.apply(chat,project,chat.reviewId,["index.html"]);
    check(readFileSync(source,"utf8").replaceAll("\r\n","\n")===target,"LIVE_APPLY_FAILED");
  } finally { tasks.suspendReviews(); }
}

async function main() {
  let run, status = 1, canClean = false;
  const offline = action==="fixture" || dispatch && action.endsWith("-local") || dashboard && ["dashboard-local","dashboard-fixture","dashboard-flow-local"].includes(action);
  try {
    check(offline || ((action==="access" || dispatch || (deepseek ? ["balance","view","code","dashboard","dashboard-regions","dashboard-flow"].includes(action) : Object.hasOwn(prompts,action))) &&
      optIn==="--live-confirm-price-"+localDay()),"LIVE_OPT_IN_REQUIRED");
    // The parent test owns this unique profile and removes it only after
    // Chromium releases its session databases and the child exits.
    if(endurance){
      const dir=process.argv[4];
      check(dir && path.dirname(dir)===path.resolve(".local/runs") && /^flash monitor-[a-zA-Z0-9]{6}$/.test(path.basename(dir)) &&
        realpathSync.native(dir)===dir && JSON.parse(readFileSync(path.join(dir,".lcodex-run.json"),"utf8")).kind==="generated-validation-run",
        "MONITOR_PARENT_REQUIRED");
      run={root:dir};
    }else if ((flow || dispatch) && offline) {
      const dir=process.argv[3], base=path.resolve(".local/runs");
      check(dir && path.dirname(dir)===base && /^dashboard mock-[a-zA-Z0-9]{6}$/.test(path.basename(dir)) &&
        realpathSync.native(dir)===dir && JSON.parse(readFileSync(path.join(dir,".lcodex-run.json"),"utf8")).kind==="generated-validation-run",
        "FLOW_PARENT_REQUIRED");
      mkdirSync(path.join(dir,"desktop"));
      run={root:dir};
    } else run = createRunDirectory("media live");
    const root = path.join(run.root,"desktop");
    for (const dir of ["home","temp","profile/roaming","profile/local/Packages"]) mkdirSync(path.join(root,dir),{recursive:true});
    // DeepSeek uses the development ledger and never the personal CNY budget.
    // Chat, project, pricing confirmation and test results belong to the run.
    const data = offline ? root : profile, session = path.join(data,"chromium");
    if (!offline) for (const p of [profile,session,ledgerFile]) {
      check(realpathSync.native(p).toLowerCase()===p.toLowerCase(),"LIVE_PROFILE_INVALID");
    }
    app.setPath("userData",data);
    app.setPath("sessionData",session);
    check(app.requestSingleInstanceLock(),"LIVE_PROFILE_BUSY");
    await app.whenReady();
    if (!offline) balance();
    try {
      if (!offline && deepseek && action!=="access") {
        const {providerBalance}=await import("./deepseek-balance.mjs");
        const funds=await providerBalance(await credentials.read());
        if(action==="balance")log(funds);
        else check(funds.available,"DEEPSEEK_BALANCE_UNAVAILABLE");
      }
      if (action==="access") {
        const key = await credentials.read();
        for (const vision of (deepseek?[true]:[true,false])) await checkMediaAccess(vision,key,new AbortController().signal,fetch,provider);
      } else if(action!=="balance")await trial(run.root,root);
    } catch (error) {
      // A pending reservation still blocks further work. Keep the original
      // failure code as well, without logging a response body or request.
      if(!offline && /^API_(?:HTTP_[0-9]{3}|REQUEST_FAILED_USAGE_UNKNOWN|USAGE_UNKNOWN)$/.test(error?.message))
        log({requestError:error.message});
      throw error;
    } finally { if (!offline) balance(); }
    status = 0;
    canClean = !offline;
    log({action,passed:true});
  } catch (error) {
    const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(error.message) ? error.message : "LIVE_FAILED";
    log({action:Object.hasOwn(prompts,action)?action:undefined,error:code});
    // A balance-only query creates no task, review or usage evidence in the
    // temporary directory, including when the desktop already owns the lock.
    canClean = deepseek && action==="balance" || code.startsWith("MEDIA_ACCESS_") || code==="DEEPSEEK_BALANCE_UNAVAILABLE";
  } finally {
    try {
      if (run?.cleanup && canClean) run.cleanup();
      else if (run) log({run:path.basename(run.root)});
    } catch { log({error:"LIVE_CLEANUP_DEFERRED",run:path.basename(run.root)}); }
    finally { app.exit(status); }
  }
}
app.on("window-all-closed",()=>{});
void main();
