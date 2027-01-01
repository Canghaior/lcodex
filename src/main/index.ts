import { safeStorage, app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, session, shell as desktopShell } from "electron";
import { unlinkSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { commandProvider, validCommand, type AppState, type Reply, type UndoPreview, type WorkspaceSelectionView } from "../shared/contracts.js";
import { AppStore } from "./storage/store.js";
import { recoveryDraft } from "../shared/recovery-draft.js";
import { TaskTemplates } from "./storage/task-templates.js";
import { ProjectUndo } from "./storage/project-undo.js";
import { WorkspaceChoices, type WorkspaceChoice } from "./storage/workspace-choices.js";
import { assertProjectDataSeparation, hasCompetingProjectWrite, inspectProject, newChat, previewFile } from "./projects/projects.js";
import { inspectProjectHealth } from "./projects/health.js";
import { inspectDirectDependencies } from "./projects/dependencies.js";
import { inspectProjectWorkspaces, parseProjectWorkspaces } from "./projects/workspaces.js";
import { WindowsFileGuard } from "../../validation/windows-file-guard.js";
import { BudgetLedger } from "../../validation/budget.js";
import { Credentials } from "./storage/credentials.js";
import { Tasks } from "./engine/tasks.js";
import { Pricing } from "./storage/pricing.js";
import { PROVIDERS, providerProfile, type ProviderId } from "../shared/providers.js";
import { probeNodeReadiness, runtimePaths, verifyRuntime } from "./runtime.js";
import { entryFor, runScript } from "./projects/run.js";
import { previewWeb } from "./projects/web-preview.js";
import { privatePath, writePrivate, readPrivate } from "../../validation/private-files.js";
import { readRecoveryReport } from "./engine/recovery.js";
import { exportClip, exportPicture, loadPicture, prepareDesktopMedia, savePicture } from "./media/library.js";
import { buildClip } from "../shared/video.js";
import { MEDIA_LABEL, mediaRates } from "../shared/media.js";

function selectionView({ revision, choice }: { revision: string; choice: WorkspaceChoice | null }): WorkspaceSelectionView {
  return { revision, current: choice ? { relative: choice.scope.relative, name: choice.name, sourceRevision: choice.sourceRevision } : null };
}

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const testRoot = !app.isPackaged ? process.env.LCODEX_DESKTOP_TEST_ROOT : undefined;
if (testRoot && (path.dirname(realpathSync(testRoot)).toLowerCase() !== path.join(sourceRoot, ".local/runs").toLowerCase() ||
  JSON.parse(readFileSync(path.join(testRoot, ".lcodex-run.json"), "utf8")).kind !== "generated-validation-run")) throw new Error("TEST_ROOT_REFUSED");
// Explicit local profiles support portable use and isolated package acceptance.
// Require an existing, non-redirected absolute directory; never infer one from a project.
const customData = app.commandLine.getSwitchValue("user-data-dir");
if (customData && (!path.isAbsolute(customData) || realpathSync(customData).toLowerCase() !== path.resolve(customData).toLowerCase())) throw new Error("DATA_DIRECTORY_REFUSED");
const requestedDataRoot = testRoot ? path.join(testRoot, "desktop") : customData || (app.isPackaged ? app.getPath("userData") : path.join(sourceRoot, ".local", "desktop"));
mkdirSync(requestedDataRoot, { recursive: true });
// A packaged launcher can virtualize AppData without a directory junction.
// JS realpath retains that logical path; native realpath resolves the actual
// opened directory. All processes must use that same location before spawning
// an isolated shell. Existing files remain in place, including key and ledger.
privatePath(requestedDataRoot, "workspace.json");
const dataRoot = realpathSync.native(requestedDataRoot);
for (const relative of ["home", "profile/roaming", "profile/local/Packages", "temp"]) mkdirSync(path.join(dataRoot, relative), { recursive: true });
app.setPath("userData", dataRoot);
app.setPath("sessionData", path.join(dataRoot, "chromium"));
const ownsInstance = app.requestSingleInstanceLock();
app.setAppUserModelId("local.lcodex.desktop");
protocol.registerSchemesAsPrivileged([{ scheme: "lcodex", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
app.enableSandbox();
const paths = runtimePaths(sourceRoot, process.resourcesPath, app.isPackaged, app.getPath("home"));
const { engine, shell, node } = paths;
let startupStage = "READY";

async function main() {
  await app.whenReady();
  startupStage = "STORE";
  const store = new AppStore(dataRoot, app.getVersion() + (app.isPackaged ? "" : "-dev"));
  const writePolicy = "write-policy.txt";
  let autoApply = false;
  try {
    autoApply = !existsSync(privatePath(dataRoot, writePolicy)) || readPrivate(dataRoot, writePolicy, 32) === "auto";
  } catch { /* An unreadable preference must not grant write access. */ }
  const templates = new TaskTemplates(dataRoot);
  const workspaceChoices = new WorkspaceChoices(dataRoot);
  startupStage = "RUNTIME";
  const runtime = { ...await verifyRuntime(paths, process.resourcesPath, app.isPackaged), key: false, ready: false, platform: "Windows · MXC", bundled: app.isPackaged };
  const guard = runtime.shell ? new WindowsFileGuard(shell, dataRoot, paths.guard) : undefined;
  const projectUndo = guard ? new ProjectUndo(dataRoot, guard) : undefined;
  const credentialsByProvider = { deepseek: new Credentials(dataRoot), openai: new Credentials(dataRoot, "openai") };
  const pricingByProvider = { deepseek: new Pricing(dataRoot, !app.isPackaged), openai: new Pricing(dataRoot, false, "openai") };
  const budgetScope = app.isPackaged ? "personal" : "development";
  const ledgerFile = app.isPackaged ? path.join(dataRoot, "usage.jsonl") : testRoot && process.env.LCODEX_LIVE_TEST !== "1" ? path.join(testRoot, "test-budget.jsonl") : path.join(sourceRoot, ".local/state/p1-budget.jsonl");
  if (testRoot && process.env.LCODEX_LIVE_TEST !== "1" && !existsSync(ledgerFile)) BudgetLedger.initialize(ledgerFile);
  const tasksByProvider: Partial<Record<ProviderId, Tasks>> = {};
  const selectedProvider = (): ProviderId => (store.activeChatId ? store.chat(store.activeChatId)?.provider ?? "deepseek" : store.defaultProvider);
  let undoOperation: Promise<UndoPreview> | undefined;
  let playback: AppState["playback"], stopPlay: (()=>void) | undefined, playDone:Promise<void>|undefined;
  const allBusy = () => !!playback?.running || !!undoOperation || Object.values(tasksByProvider).some(tasks => tasks.busy());
  const activeWorkspaceSelection = () => {
    const active = store.chats.find(chat => chat.id === store.activeChatId);
    const project = active && store.projects.find(item => item.id === active.projectId);
    if (!project) return undefined;
    try { return { projectId: project.id, selection: selectionView(workspaceChoices.read(project)) }; }
    catch { return undefined; } // The explicit settings and send paths report corrupt local evidence.
  };
  let stateRevision = 0;
  const state = (refreshProjectSettings = false): AppState => {
    const provider = selectedProvider(), profile = providerProfile(provider);
    const tasks = tasksByProvider[provider], credentials = credentialsByProvider[provider], pricing = pricingByProvider[provider];
    runtime.key = credentials.present(); runtime.ready = runtime.engine && runtime.shell && runtime.node && runtime.key && !tasks?.budgetError && tasks?.budget().pending === 0 && pricing.status().current;
    const historyCompactionNeedsCheck = store.activeChatId && tasks?.compactionNeedsCheck(store.activeChatId);
    const taskPause = store.activeChatId ? tasks?.pauseState(store.activeChatId) : undefined;
    const workspaceSelection = activeWorkspaceSelection();
    const liveText=tasks?.liveText(store.activeChatId);
    return store.state({ autoApply, ...(liveText ? {liveText}:{}), ...(playback ? {playback} : {}), revision: ++stateRevision, provider, busy: allBusy(), runtime, budget: tasks?.budget() ?? { currency: profile.currency, committed: 0, unknown: 0, estimated: 0, limit: 10, perTask: 1, pending: 0, pendingCost: 0, revision: "", configured: false, scope: provider === "openai" ? "personal" : budgetScope, error: "RUNTIME_UNAVAILABLE" }, pricing: pricing.status(), executionAvailable: !!tasks,
      ...(historyCompactionNeedsCheck ? { historyCompactionNeedsCheck: true } : {}), ...(taskPause ? { taskPause } : {}),
      ...(workspaceSelection ? { workspaceSelection } : {}) }, refreshProjectSettings);
  };
  startupStage = "WINDOW";
  const rendererRoot = realpathSync(path.join(sourceRoot, "dist/renderer"));
  protocol.handle("lcodex", request => {
    const url = new URL(request.url);
    if (url.hostname !== "app" || request.method !== "GET") return new Response("Refused", { status: 403 });
    let relative: string;
    try { relative = decodeURIComponent(url.pathname); } catch { return new Response("Invalid", { status: 400 }); }
    if (relative === "/") relative = "/index.html";
    const file = path.resolve(rendererRoot, "." + relative);
    const within = path.relative(rendererRoot, file);
    if (within.startsWith("..") || path.isAbsolute(within) || !existsSync(file)) return new Response("Not found", { status: 404 });
    const final = realpathSync(file), realWithin = path.relative(rendererRoot, final);
    if (realWithin.startsWith("..") || path.isAbsolute(realWithin)) return new Response("Refused", { status: 403 });
    return net.fetch(pathToFileURL(final).href);
  });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith("lcodex://app/") && !details.url.startsWith("file://") }));
  Menu.setApplicationMenu(null);
  const win = new BrowserWindow({ width: 1500, height: 960, minWidth: 780, minHeight: 600, show: false, backgroundColor: "#ffffff", title: "lcodex", frame: false,
    webPreferences: { preload: path.join(sourceRoot, "dist/src/preload/index.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false } });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", event => event.preventDefault());
  win.webContents.on("will-attach-webview", event => event.preventDefault());
  // UI state comes from a fresh snapshot on mount. The main process owns
  // running operations. Recreating the document must never replay an IPC.
  function publishPlay() {
    if (!win.isDestroyed() && !win.webContents.isDestroyed() && !win.webContents.isCrashed())
      win.webContents.send("lcodex:state",state());
  }
  app.on("second-instance", () => { if (win.isMinimized()) win.restore(); win.show(); win.focus(); });
  if (guard && runtime.engine && runtime.node) for (const provider of PROVIDERS) {
    tasksByProvider[provider] = new Tasks({ provider, root: dataRoot, engine, shell, node, scriptDirectory: paths.guard,
      ledgerFile: provider === "openai" ? path.join(dataRoot, "openai-usage-usd.jsonl") : ledgerFile,
      budgetScope: provider === "openai" ? "personal" : budgetScope, pricing: pricingByProvider[provider], guard, credentials: credentialsByProvider[provider], store, workspaceChoices,
      ...(projectUndo ? { undo: projectUndo } : {}),
      notify: publishPlay });
  }
  const draftPath=(id:string)=>"chats/"+id+".draft";
  // Keep the latest encrypted value on the host across renderer switches.
  const drafts=new Map<string,{encrypted:string;timer:NodeJS.Timeout}>();
  function flushDraft(id:string) {
    const draft=drafts.get(id);
    if (!draft) return;
    clearTimeout(draft.timer);
    writePrivate(dataRoot,draftPath(id),draft.encrypted);
    drafts.delete(id);
  }
  function eraseDraft(id:string) {
    const draft=drafts.get(id);
    if (draft) {clearTimeout(draft.timer);drafts.delete(id);}
    const file=privatePath(dataRoot,draftPath(id));
    if (existsSync(file)) unlinkSync(file);
  }
  let closePending = false;
  win.on("close", event => {
    try { for (const id of drafts.keys()) flushDraft(id); }
    catch {
      event.preventDefault();
      void dialog.showMessageBox(win,{message:"草稿写入失败，请检查磁盘或清空草稿后再关闭。",type:"warning"});
      return;
    }
    if (playback?.running) {
      event.preventDefault();
      stopPlay?.();
      void playDone?.then(()=>{if(!win.isDestroyed())win.close();});
      return;
    }
    if (allBusy()) {
      event.preventDefault();
      if (!closePending) { closePending = true; void Promise.all([...Object.values(tasksByProvider).map(tasks => tasks.stopAll()), undoOperation?.catch(() => undefined)]).then(() => {
        closePending = false;
        if (store.chats.some(chat => chat.execution === "reconcile")) dialog.showMessageBox(win, { type: "warning", title: "任务需要核对", message: "未能确认最后一次操作的完整结果。记录已保留，请查看任务状态后再关闭。", buttons: ["保留窗口"] });
        else win.close();
      }).catch(() => { closePending = false; }); }
      return;
    }
    try { for (const tasks of Object.values(tasksByProvider)) tasks.suspendReviews(); }
    catch { event.preventDefault(); void dialog.showMessageBox(win, { type: "warning", title: "审阅记录需要核对", message: "未能安全保存待应用改动的交接记录。窗口和文件基线已保留，请检查磁盘后重试。", buttons: ["保留窗口"] }); }
  });
  let choosing = false, dispatching = false;
  ipcMain.handle("lcodex:request", async (event, command: unknown): Promise<Reply> => {
    if (event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame || event.senderFrame?.url !== "lcodex://app/index.html" || !validCommand(command)) return { ok: false, code: "IPC_REFUSED" };
    const provider = selectedProvider(), target = commandProvider(command);
    if (target && target !== provider) return { ok: false, code: "PROVIDER_CHANGED" };
    const tasks = tasksByProvider[provider];
    const credentials = credentialsByProvider[provider], pricing = pricingByProvider[provider];
    const sessionControl = ["stop", "pause-at-safe-point", "continue-summary", "continue-work"].includes(command.type);
    const serialize = !sessionControl && !["media-stop", "snapshot", "open-file", "select-chat", "window", "stop-project", "read-draft", "save-draft", "search-local"].includes(command.type);
    if (serialize && dispatching) return { ok: false, code: "TASK_ALREADY_RUNNING" };
    if (serialize) dispatching = true;
    try {
      if (command.type === "video-export") {
        if (allBusy() || !store.chat(command.chatId) || store.activeChatId!==command.chatId) throw Error("MEDIA_UNAVAILABLE");
        const bytes=buildClip(command.frames);
        const selected=await dialog.showSaveDialog(win,{title:"另存静音短片到项目外的新文件",defaultPath:"lcodex-clip.webm",
          filters:[{name:"WebM",extensions:["webm"]}]});
        if (selected.canceled || !selected.filePath) return {ok:true,state:state(),media:{cancelled:true}};
        if (allBusy() || store.activeChatId!==command.chatId) throw Error("MEDIA_UNAVAILABLE");
        exportClip(selected.filePath,bytes,[dataRoot,...store.projects.map(p=>p.path)]);
        return {ok:true,state:state()};
      }
      if (command.type === "media-run" || command.type === "media-read" || command.type === "media-export" || command.type === "media-stop") {
        const chat = store.chat(command.chatId);
        if (!tasks || !chat || (chat.provider ?? "deepseek") !== provider || store.activeChatId !== chat.id ||
          (provider === "deepseek" && (command.type === "media-read" || command.type === "media-export")))
          throw Error("MEDIA_PROVIDER_INVALID");
        if (command.type === "media-stop") {
          tasks.stopMedia(chat.id);
          return { ok: true, state: state() };
        }
        if (allBusy()) throw Error("TASK_ALREADY_RUNNING");
        if (command.type === "media-run") {
          if (!["idle", "ended"].includes(chat.execution) || chat.changes.some(c => c.status === "pending" || c.status === "needs-reconcile"))
            throw Error("TASK_REVIEW_OR_RECONCILE_REQUIRED");
          if (!credentials.present()) throw Error("KEY_MISSING");
          pricing.requireCurrent();
          const run = prepareDesktopMedia(command);
          const profile = providerProfile(provider);
          if (!run.vision && !safeStorage.isEncryptionAvailable()) throw Error("KEY_ENCRYPTION_UNAVAILABLE");
          const decision = await dialog.showMessageBox(win, { type: "question", title: "确认图片请求",
            message: MEDIA_LABEL[run.mode] + " · 发送给 " + profile.providerLabel + "？",
            detail: [run.source ? "将上传预览图（" + run.source.width + " × " + run.source.height + "）和描述。请确认已遮挡隐私信息。" : "仅发送描述，不上传图片或项目。",
              mediaRates(run.mode, provider), "本次预留 " + profile.symbol + (run.reserve / 1e6).toFixed(6) + "，按返回用量估算。中断也可能产生费用。",
              run.vision ? "仅分析，不执行工具或修改文件。" : "生成一张 1024 × 1024 PNG。请核对当前图片费率。"].join("\n"),
            buttons: ["取消", "确认费率并发送"], defaultId: 0, cancelId: 0 });
          if (decision.response !== 1) return { ok: true, state: state(), media: { cancelled: true } };
          const messageId = await store.hold(chat.id, () => tasks.runMedia(chat, run, (id, bytes) => savePicture(dataRoot, chat.id, id, bytes)));
          return { ok: true, state: state(), media: { messageId } };
        }
        const bytes = loadPicture(dataRoot, chat, command.messageId);
        if (command.type === "media-read") return { ok: true, state: state(), media: { png: bytes.toString("base64") } };
        const selected = await dialog.showSaveDialog(win, { title: "另存到项目外的新文件", defaultPath: "lcodex-" + command.messageId.slice(0, 8) + ".png",
          filters: [{ name: "PNG", extensions: ["png"] }] });
        if (selected.canceled || !selected.filePath) return { ok: true, state: state(), media: { cancelled: true } };
        if (store.activeChatId !== chat.id) throw Error("MEDIA_UNAVAILABLE");
        exportPicture(selected.filePath, bytes, [dataRoot, ...store.projects.map(p => p.path)]);
        return { ok: true, state: state() };
      } else if (command.type === "choose-project") {
        if (choosing) throw new Error("PROJECT_SELECTION_BUSY");
        choosing = true;
        try {
          const result = await dialog.showOpenDialog(win, { title: "选择本地项目", properties: ["openDirectory"] });
          if (!result.canceled && result.filePaths[0]) {
            if (!guard) throw new Error("SHELL_UNAVAILABLE");
            assertProjectDataSeparation(result.filePaths[0], dataRoot);
            const candidate = await inspectProject(result.filePaths[0], guard);
            const old = store.projects.find(project => project.path.toLowerCase() === candidate.path.toLowerCase());
            if (old) { old.files = candidate.files; old.excluded = candidate.excluded; }
            else store.projects.push(candidate);
            const chat = newChat(old?.id ?? candidate.id, store.defaultProvider); store.chats.push(chat); store.activeChatId = chat.id;
            store.save();
          }
        } finally { choosing = false; }
      } else if (command.type === "prepare-recovery-draft") {
        if (allBusy()) throw Error("TASK_ALREADY_RUNNING");
        const source = store.activeChatId === command.chatId && store.chat(command.chatId);
        const draft = source && recoveryDraft(source);
        if (!source || !draft) throw Error("RECOVERY_DRAFT_UNAVAILABLE");
        if (store.chats.length >= 1000) throw Error("CHAT_COUNT_LIMIT");
        if (!safeStorage.isEncryptionAvailable()) throw Error("KEY_ENCRYPTION_UNAVAILABLE");
        const chat = newChat(source.projectId, source.provider);
        writePrivate(dataRoot, draftPath(chat.id), safeStorage.encryptString(draft).toString("base64"));
        store.chats.push(chat);
        store.activeChatId = chat.id;
        try { store.save(); }
        catch(error) {
          store.chats.pop();
          store.activeChatId = source.id;
          eraseDraft(chat.id);
          throw error;
        }
      } else if (command.type === "new-chat") {
        if (!store.projects.some(project => project.id === command.projectId)) throw new Error("PROJECT_NOT_FOUND");
        const chat = newChat(command.projectId, store.defaultProvider); store.chats.push(chat); store.activeChatId = chat.id; store.save();
      } else if (command.type === "set-auto-apply") {
        if (allBusy()) throw new Error("TASK_ALREADY_RUNNING");
        writePrivate(dataRoot, writePolicy, command.enabled ? "auto" : "manual");
        autoApply = command.enabled;
      } else if (command.type === "set-provider") {
        if (allBusy()) throw new Error("TASK_ALREADY_RUNNING");
        const chat = store.activeChatId ? store.chat(store.activeChatId) : undefined;
        if (chat && (chat.execution !== "idle" || chat.messages.length || chat.tools.length || existsSync(path.join(dataRoot, "tasks", chat.id)))) throw new Error("CHAT_MODEL_LOCKED");
        store.defaultProvider = command.provider;
        if (chat) { chat.provider = command.provider; chat.model = providerProfile(command.provider).id; }
        store.save();
      } else if (command.type === "select-chat") {
        if (!store.chats.some(chat => chat.id === command.chatId)) throw new Error("CHAT_NOT_FOUND");
        store.activeChatId = command.chatId; store.save();
      } else if (command.type === "set-mode") {
        const chat = store.chat(command.chatId);
        if (!chat || !["idle", "ended"].includes(chat.execution) || chat.changes.some(change => ["pending", "needs-reconcile"].includes(change.status))) throw new Error("CHAT_MODE_LOCKED");
        chat.mode = command.mode; store.save();
      } else if (command.type === "read-draft" || command.type === "save-draft") {
        const id=command.chatId, relative=draftPath(id);
        if (!store.chats.some(c=>c.id===id)) throw Error("CHAT_NOT_FOUND");
        const file=privatePath(dataRoot,relative);
        if(command.type==="save-draft" && !command.text) {
          eraseDraft(id);
        } else if(command.type==="save-draft") {
          if (!safeStorage.isEncryptionAvailable()) throw Error("KEY_ENCRYPTION_UNAVAILABLE");
          const encrypted=safeStorage.encryptString(command.text).toString("base64");
          const previous=drafts.get(id); if(previous)clearTimeout(previous.timer);
          drafts.set(id,{encrypted,timer:setTimeout(()=>{
            try {flushDraft(id);} catch { /* Keep ciphertext for the close-time retry. */ }
          },350)});
        } else {
          flushDraft(id);
          return {ok:true,state:state(),draft:existsSync(file)?safeStorage.decryptString(Buffer.from(readPrivate(dataRoot,relative,131072),"base64")):""};
        }
      } else if (command.type === "stop-project") {
        if (playback?.projectId===command.projectId) stopPlay?.();
      } else if (command.type === "show-folder" || command.type === "run-project" || command.type==="search-local") {
        const project=store.projects.find(p=>p.id===command.projectId);
        if (!project || !guard || realpathSync.native(project.path).toLowerCase()!==project.path.toLowerCase()) throw Error("PROJECT_UNAVAILABLE");
        assertProjectDataSeparation(project.path,dataRoot);
        if (command.type==="show-folder") {
          if(await desktopShell.openPath(project.path)) throw Error("PROJECT_UNAVAILABLE");
        } else if (command.type==="search-local") {
          const query=command.text.toLowerCase(), matches=(s:string)=>s.toLowerCase().includes(query);
          const tree=await guard.capture(project.path);
          const files=tree.files.filter(f=>f.kind==="text" && project.files.includes(f.relative) &&
            (matches(f.relative)||matches(Buffer.from(f.base64,"base64").toString("utf8")))).slice(0,50).map(f=>f.relative);
          const chats=store.searchMessages(query);
          return {ok:true,state:state(),matches:{chats,files}};
        } else {
          if (allBusy() || !runtime.engine || !runtime.node || hasCompetingProjectWrite(path.join(dataRoot,"reviews"),project,store.projects,store.chats)) throw Error("PROJECT_RUN_BLOCKED");
          const tree=await guard.capture(project.path),entry=entryFor(tree);
          const answer=await dialog.showMessageBox(win,{type:"question",title:"运行项目",message:"运行 "+entry+"？",
            detail:"仅运行已应用的项目快照。网页在临时预览窗口打开，脚本在只读隔离副本运行，最长 5 分钟。不会调用模型或安装依赖。",buttons:["取消","运行"],defaultId:0,cancelId:0});
          if (answer.response!==1 || win.isDestroyed()) return {ok:true,state:state()};
          if (/\.html?$/i.test(entry)) {
            const preview=await previewWeb(win,tree,entry);
            playback={projectId:project.id,entry,running:true,output:"本地预览已打开，交互效果待体验。"};
            stopPlay=()=>{if(!preview.isDestroyed())preview.destroy();};
            playDone=new Promise<void>(resolve=>preview.once("closed",()=>{
              playback={projectId:project.id,entry,running:false,output:"预览已关闭。"};stopPlay=undefined;publishPlay();resolve();
            }));
          } else {
            const abort=new AbortController();
            const current={projectId:project.id,entry,running:true,output:"正在隔离副本中运行…"};
            playback=current;stopPlay=()=>abort.abort();
            playDone=runScript({engine,shell,node,dataRoot,scriptDirectory:paths.guard},tree,abort.signal).then(result=>{
              playback={...current,...result,running:false};
            }).catch((error:unknown)=>{
              playback={...current,running:false,output:error instanceof Error && error.message.startsWith("PYTHON_RUNTIME")?
                "未找到已验证的 Python 3.12 环境，未运行。":"隔离运行失败或无法确认退出，请核对运行环境。"};
            }).finally(()=>{stopPlay=undefined;publishPlay();});
          }
        }
      } else if (command.type === "open-file") {
        const project = store.projects.find(project => project.id === command.projectId);
        if (!project || !guard) throw new Error("PROJECT_UNAVAILABLE");
        const file = await previewFile(project, command.relative, guard);
        return { ok: true, state: state(), file };
      } else if (command.type === "inspect-project" || command.type === "check-project-readiness" || command.type === "inspect-project-workspaces") {
        const project = store.projects.find(project => project.id === command.projectId);
        if (!project) throw new Error("PROJECT_NOT_FOUND");
        if (!guard) throw new Error("PROJECT_UNAVAILABLE");
        assertProjectDataSeparation(project.path, dataRoot);
        if (command.type === "inspect-project-workspaces") {
          const report = await inspectProjectWorkspaces(project, guard);
          return { ok: true, state: state(), projectWorkspaces: { projectId: project.id, report, selection: selectionView(workspaceChoices.read(project)) } };
        }
        if (command.type === "check-project-readiness") {
          const [runtimeNode, dependencies] = await Promise.all([probeNodeReadiness(runtime.node ? node : undefined, dataRoot), inspectDirectDependencies(project, guard)]);
          return { ok: true, state: state(), projectReadiness: { projectId: project.id, node: runtimeNode, dependencies } };
        }
        const projectHealth = await inspectProjectHealth(project, guard);
        return { ok: true, state: state(), projectHealth, projectWorkspaceSelection: { projectId: project.id, selection: selectionView(workspaceChoices.read(project)) } };
      } else if (command.type === "set-project-workspace") {
        if (allBusy()) throw new Error("TASK_ALREADY_RUNNING");
        const project = store.projects.find(project => project.id === command.projectId);
        if (!project) throw new Error("PROJECT_NOT_FOUND");
        if (workspaceChoices.read(project).revision !== command.expectedRevision) throw new Error("WORKSPACE_SELECTION_CHANGED");
        const requested = command.selection;
        let choice: WorkspaceChoice | null = null;
        if (requested) {
          if (!guard) throw new Error("PROJECT_UNAVAILABLE");
          assertProjectDataSeparation(project.path, dataRoot);
          const captured = await guard.captureScoped(project.path, requested.relative).catch(() => { throw new Error("WORKSPACE_SELECTION_SOURCE_CHANGED"); });
          const report = parseProjectWorkspaces(captured), selected = report.packages.find(item => item.relative === requested.relative);
          if (report.status !== "available" || report.sourceRevision !== requested.sourceRevision || !selected) throw new Error("WORKSPACE_SELECTION_SOURCE_CHANGED");
          choice = { sourceRevision: requested.sourceRevision, rootIdentity: captured.rootIdentity, scope: captured.scope, name: selected.name };
        }
        const selection = selectionView(workspaceChoices.save(project, command.expectedRevision, choice));
        return { ok: true, state: state(), projectWorkspaceSelection: { projectId: project.id, selection } };
      } else if (command.type === "list-task-templates" || command.type === "save-task-template" || command.type === "delete-task-template") {
        const templateLibrary = command.type === "list-task-templates" ? templates.list() : command.type === "save-task-template" ?
          templates.save(command.expectedRevision, command.title, command.text, command.templateId) : templates.remove(command.expectedRevision, command.templateId);
        return { ok: true, state: state(), templateLibrary };
      } else if (command.type === "preview-project-undo" || command.type === "restore-project-undo") {
        if (!projectUndo) throw new Error("PROJECT_UNAVAILABLE");
        if (allBusy()) throw new Error("TASK_ALREADY_RUNNING");
        const project = store.projects.find(project => project.id === command.projectId);
        if (!project) throw new Error("PROJECT_NOT_FOUND");
        assertProjectDataSeparation(project.path, dataRoot);
        const reviewPending = hasCompetingProjectWrite(path.join(dataRoot, "reviews"), project, store.projects, store.chats);
        if (reviewPending) {
          if (command.type === "restore-project-undo") throw new Error("PROJECT_LOCK_BUSY_RECONCILE_REQUIRED");
          return { ok: true, state: state(), undoPreview: { projectId: project.id, status: "needs-reconcile", files: [] } };
        }
        if (command.type === "preview-project-undo") {
          const undoPreview = await projectUndo.preview(project);
          return { ok: true, state: state(), undoPreview };
        }
        let undoPreview: UndoPreview;
        undoOperation = projectUndo.restore(project, command.expectedRevision);
        try { undoPreview = await undoOperation; }
        finally { undoOperation = undefined; }
        return { ok: true, state: state(), undoPreview };
      } else if (command.type === "set-key" || command.type === "delete-key") {
        if (allBusy()) throw new Error("TASK_ALREADY_RUNNING");
        if (command.type === "set-key") await credentials.save(command.key); else credentials.remove();
      } else if (command.type === "set-test-command") {
        if (allBusy()) throw new Error("TASK_ALREADY_RUNNING");
        const project = store.projects.find(project => project.id === command.projectId); if (!project) throw new Error("PROJECT_NOT_FOUND");
        store.setVerificationCommand(project, command.command, command.expectedRevision);
      } else if (["confirm-price", "open-pricing", "configure-budget", "disable-budget-amount-cap", "account-unknown", "recover-budget-lock"].includes(command.type)) {
        if (!tasks) throw new Error("RUNTIME_UNAVAILABLE");
        if (allBusy()) throw new Error("TASK_ALREADY_RUNNING");
        if (command.type === "open-pricing") await desktopShell.openExternal(pricing.status().source);
        if (command.type === "confirm-price") pricing.confirm();
        if (command.type === "configure-budget") tasks.configureBudget(command.totalMicros, command.trialMicros);
        if (command.type === "disable-budget-amount-cap") tasks.disableBudgetAmountCap();
        if (command.type === "account-unknown") tasks.accountUnknown(command.revision);
        if (command.type === "recover-budget-lock") await tasks.recoverBudget();
      } else if (command.type === "check-connection") {
        if (!tasks) throw new Error("RUNTIME_UNAVAILABLE");
        if (allBusy()) throw new Error("TASK_ALREADY_RUNNING");
        await tasks.checkConnection();
        return { ok: true, state: state(), connectionVerified: true, connectionProvider: provider };
      } else if (command.type === "read-recovery") {
        const chat = store.chat(command.chatId); if (!chat) throw new Error("CHAT_NOT_FOUND");
        return { ok: true, state: state(), recovery: readRecoveryReport(dataRoot, chat) };
      } else if (sessionControl || ["send", "send-workspace", "apply", "preview-review-hunks", "apply-review-hunks", "discard", "reopen-review", "delete-chat", "abandon-isolated", "reconcile-task", "compact-history"].includes(command.type)) {
        if (!("chatId" in command)) throw new Error("RUNTIME_UNAVAILABLE");
        const chat = store.chat(command.chatId); if (!chat) throw new Error("CHAT_NOT_FOUND");
        const tasks = tasksByProvider[chat.provider ?? "deepseek"]; if (!tasks) throw new Error("RUNTIME_UNAVAILABLE");
        if (!sessionControl && allBusy()) throw new Error("TASK_ALREADY_RUNNING");
        const project = store.projects.find(project => project.id === chat.projectId); if (!project) throw new Error("PROJECT_NOT_FOUND");
        if (command.type === "reconcile-task") {
          const recovery = await store.hold(chat.id, () => tasks.reconcileTask(chat, project));
          return { ok: true, state: state(), recovery };
        }
        if (command.type === "preview-review-hunks") return { ok: true, state: state(), hunkPlan: tasks.previewHunks(chat, command.reviewId, command.relative) };
        await store.hold(chat.id, async () => {
          if (command.type === "send") await tasks.start(chat, project, command.text, undefined, command.profile, autoApply);
          if (command.type === "send-workspace") await tasks.start(chat, project, command.text, command.expectedSelectionRevision, command.profile, autoApply);
          if (command.type === "compact-history") await tasks.compactHistory(chat, project);
          if (command.type === "stop") tasks.stop(chat.id);
          if (command.type === "pause-at-safe-point") tasks.requestPause(chat);
          if (command.type === "continue-work") tasks.continueSummary(chat, true, command.text.trim());
          if (command.type === "continue-summary") tasks.continueSummary(chat);
          if (command.type === "apply") await tasks.apply(chat, project, command.reviewId, command.files);
          if (command.type === "apply-review-hunks") await tasks.apply(chat, project, command.reviewId, [command.relative], { relative: command.relative, planId: command.planId, hunks: command.hunks });
          if (command.type === "discard") tasks.discard(chat, command.reviewId);
          if (command.type === "reopen-review") await tasks.reopenReview(chat, project);
          if (command.type === "delete-chat") {
            await tasks.deleteChat(chat);
            eraseDraft(chat.id);
          }
          if (command.type === "abandon-isolated") await tasks.abandonIsolated(chat, project);
        });
      } else if (command.type === "window") {
        if (command.action === "minimize") win.minimize();
        if (command.action === "maximize") win.isMaximized() ? win.unmaximize() : win.maximize();
        if (command.action === "close") win.close();
      }
      return { ok: true, state: state(command.type === "snapshot") };
    } catch (error) { return { ok: false, code: error instanceof Error && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.message) ? error.message : "ACTION_FAILED" }; }
    finally { if (serialize) dispatching = false; }
  });
  startupStage = "LOAD";
  await win.loadURL("lcodex://app/index.html");
  let lastRecovery = -Infinity;
  let recovering = false;
  win.webContents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit" || recovering || closePending || win.isDestroyed()) return;
    recovering = true;
    const recover = async () => {
      let ask = performance.now() - lastRecovery < 60000;
      while (!closePending && !win.isDestroyed()) {
        if (ask) {
          const decision = await dialog.showMessageBox(win, { type:"warning", title:"界面恢复",
            message:"界面多次异常退出，后台任务可能仍在运行。重新加载只会读取当前状态。关闭会尝试停止任务。",
            buttons:["重新加载","关闭窗口"], defaultId:0, cancelId:1 });
          if (win.isDestroyed() || closePending) return;
          if (decision.response !== 0) { win.close(); return; }
        }
        lastRecovery = performance.now();
        try {
          await win.loadURL("lcodex://app/index.html");
          if (!win.isDestroyed() && !win.webContents.isCrashed()) return;
        } catch { /* A second crash or a load failure requires a decision. */ }
        ask = true;
      }
    };
    void recover().catch(() => {
      if (!win.isDestroyed()) dialog.showErrorBox("无法恢复界面","请关闭后重新启动，核对任务状态再继续。");
    }).finally(() => { recovering = false; });
  });
  win.show();
}
if (ownsInstance) main().catch((error: unknown) => {
  // Fixed stages and bounded codes make a startup failure diagnosable without
  // exposing error messages, file paths, configuration contents or credentials.
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : "UNKNOWN";
  const diagnostic = `START_${startupStage}_${code}`;
  console.error("LCODEX_START_FAILED", diagnostic);
  dialog.showErrorBox("lcodex 无法启动", `本地配置或运行文件无法读取。错误码：${diagnostic}。请保留应用数据目录供核对，不要删除任务记录。`);
  app.exit(1);
});
else app.exit(0);
app.on("window-all-closed", () => app.quit());
