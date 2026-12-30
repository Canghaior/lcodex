import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { AppStore } from "../dist/src/main/storage/store.js";
import { newChat } from "../dist/src/main/projects/projects.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { stopAndCloseDesktop } from "./desktop-helpers.mjs";
import { contentHash } from "../dist/validation/windows-file-guard.js";
import { validCommand } from "../dist/src/shared/contracts.js";
import { recoveryDraft } from "../dist/src/shared/recovery-draft.js";
import { BudgetLedger } from "../dist/validation/budget.js";

test("draft preserves user corrections but rejects review state, invalid anchors, media, and IPC injection",()=>{
  const chat=newChat(randomUUID());
  chat.execution="failed";
  chat.messages=[{role:"user",id:"goal",text:"修复导航并验证"},{role:"assistant",id:"hidden",text:"MODEL_PRIVATE"},
    {role:"user",id:"next",text:"继续"},{role:"user",id:"amend",text:"保留标题"}];
  chat.stats={messageOffset:2,plan:{messageId:"goal",inherited:true}};
  const draft=recoveryDraft(chat);
  assert.match(draft,/修复导航并验证.*保留标题/);
  assert.doesNotMatch(draft,/MODEL_PRIVATE/);
  const command={type:"prepare-recovery-draft",chatId:chat.id};
  assert.ok(validCommand(command));
  assert.ok(!validCommand({...command,mode:"write"}));
  assert.ok(!validCommand({...command,text:"injected"}));
  for(const change of [{reviewId:"yes"},{execution:"running"},{stats:{messageOffset:-1}},
    {stats:{messageOffset:2,plan:{messageId:"hidden",inherited:true}}},{changes:[{status:"pending"}]},
    {messages:[...chat.messages,{role:"user",text:"从截图提取的视觉参考"}]},
    {messages:[...chat.messages,{role:"assistant",media:{mode:"code"}}]}])
    assert.equal(recoveryDraft({...chat,...change}),undefined);
});

for (const modern of [false, true]) test(`early-interrupted chat exposes persistent recovery without credentials or replay (proven=${modern})`, { timeout: 90000 }, async () => {
  const run = createRunDirectory("recovery desktop"), root = path.join(run.root, "desktop"), projectPath = path.join(run.root, "project");
  mkdirSync(projectPath); mkdirSync(path.join(run.root, "temp")); writeFileSync(path.join(projectPath, "keep.txt"), "ORIGINAL_UNCHANGED");
  const project = { id: randomUUID(), path: projectPath, name: "early crash", files: ["keep.txt"], excluded: 0 };
  const store = new AppStore(root), chat = newChat(project.id); chat.execution = "running"; chat.title = "旧任务未完整启动";
  store.defaultProvider="openai";
  chat.stats={messageOffset:0,toolOffset:0,started:Date.now(),used:0,available:null,requestCap:4,toolCap:4};
  chat.messages=[{role:"user",id:randomUUID(),text:"核对项目导航和标题"},{role:"assistant",id:randomUUID(),text:"MODEL_PRIVATE"}];
  store.projects.push(project); store.chats.push(chat); store.activeChatId = chat.id; store.save();
  let lockFile, turnRoot;
  if (modern) {
    const chatRoot = path.join(root, "tasks", chat.id), taskId = randomUUID(), review = path.join(root, "reviews", taskId);
    turnRoot = path.join(chatRoot, "turns", randomUUID()); mkdirSync(turnRoot, { recursive: true }); mkdirSync(path.join(review, "private"), { recursive: true }); mkdirSync(path.join(review, "workspace"));
    const canonical = realpathSync(projectPath), projectHash = contentHash(process.platform === "win32" ? canonical.toLowerCase() : canonical);
    const task = { version: 2, chatId: chat.id, projectId: project.id, taskDirectory: review, runRoot: turnRoot, previousTurnId: null, mode: "read", state: "prepared" };
    for (const directory of [chatRoot, turnRoot]) writeFileSync(path.join(directory, "task.json"), JSON.stringify(task));
    writeFileSync(path.join(chatRoot, "attempt.json"), JSON.stringify({ version: 1, chatId: chat.id, projectId: project.id, runRoot: turnRoot, phase: "preparing" }));
    writeFileSync(path.join(review, "private/baseline.json"), JSON.stringify({ taskId, projectId: projectHash, files: [], excluded: [] }));
    writeFileSync(path.join(review, "private/apply.jsonl"), JSON.stringify({ type: "created", taskId, projectId: projectHash }) + "\n");
    const stopped = spawnSync(process.execPath, ["-e", ""], { windowsHide: true }); assert.equal(stopped.status, 0);
    lockFile = path.join(root, "reviews", projectHash + ".lock");
    writeFileSync(lockFile, JSON.stringify({ version: 1, projectId: projectHash, ownerTaskId: taskId, pid: stopped.pid, token: randomUUID() }));
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(key.toUpperCase())));
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: path.join(run.root, "temp"), TMP: path.join(run.root, "temp") });
  const packaged=process.env.LCODEX_PACKAGE_EXECUTABLE;
  const budgetFile=packaged?path.join(root,"usage.jsonl"):path.join(run.root,"test-budget.jsonl");
  if(packaged){
    assert.equal(realpathSync.native(packaged),packaged);
    assert.equal(path.dirname(path.dirname(path.dirname(packaged))),path.resolve(".local"));
    assert.match(path.basename(path.dirname(path.dirname(packaged))),/^releases(?:-p4-[a-f0-9]{7,40})?$/);
    assert.equal(path.basename(path.dirname(packaged)),"win-unpacked");
    assert.equal(path.basename(packaged),"lcodex.exe");
    BudgetLedger.initialize(budgetFile,undefined,"personal");
  }
  const launch=()=>_electron.launch({executablePath:packaged||electronPath,
    args:packaged?["--user-data-dir="+root]:["."],cwd:packaged?run.root:path.resolve("."),env});
  let app, clean = false;
  try {
    app = await launch();
    let page = await app.firstWindow(); await page.getByRole("button", { name: "只读核对任务记录", exact: true }).waitFor();
    const before = await page.evaluate(() => window.lcodex.request({ type: "snapshot" }));
    assert.equal(before.state.runtime.key, false); assert.equal(before.state.chats[0].execution, "reconcile");
    assert.equal(before.state.runtime.bundled,!!packaged);
    const budgetBefore = readFileSync(budgetFile);
    const chatBefore = readFileSync(path.join(root, "chats", chat.id + ".json"));
    await page.getByRole("button", { name: "只读核对任务记录", exact: true }).click();
    const explanation = modern ? "完整的新格式准备记录证明本次引擎启动尚未开始；仍需明确放弃才能处理项目锁。" : "未找到这次任务的准备记录；不能据此认定没有执行。";
    await page.getByText(explanation, { exact: true }).waitFor();
    const reportFile = path.join(root, "recovery", chat.id + ".json"), report = JSON.parse(readFileSync(reportFile, "utf8"));
    assert.equal(report.processes, modern ? "proven-not-started" : "unknown"); assert.equal(report.nextAction, modern ? "abandon-isolated" : "keep-records");
    assert.equal(existsSync(path.join(root, "tasks")), modern, "Inspection must not invent a task or start an engine");
    if (modern) { assert.equal(existsSync(lockFile), true); assert.equal(existsSync(path.join(turnRoot, "outcome.json")), false); }
    assert.deepEqual(readFileSync(path.join(root, "chats", chat.id + ".json")), chatBefore, "Inspection does not rewrite the old chat");
    await app.close(); app = await launch(); page = await app.firstWindow();
    await page.getByText(explanation, { exact: true }).waitFor();
    assert.equal(JSON.parse(readFileSync(reportFile, "utf8")).id, report.id, "Restart displays the prior report without re-running recovery");
    const after = await page.evaluate(() => window.lcodex.request({ type: "snapshot" }));
    assert.equal(after.state.chats[0].execution, "reconcile"); assert.equal(after.state.runtime.key, false);
    assert.deepEqual(readFileSync(budgetFile), budgetBefore); assert.equal(readFileSync(path.join(projectPath, "keep.txt"), "utf8"), "ORIGINAL_UNCHANGED");
    assert.equal(existsSync(path.join(root, "tasks")), modern);
    if (modern) {
      await page.getByRole("button", { name: "核对并放弃本次隔离尝试", exact: true }).click();
      await page.getByRole("button", { name: "新建聊天继续工作", exact: true }).waitFor();
      const stopped = await page.evaluate(() => window.lcodex.request({ type: "snapshot" }));
      assert.equal(stopped.state.chats[0].execution, "stopped"); assert.equal(stopped.state.chats[0].verification, "unverified");
      assert.equal(existsSync(lockFile), false, "Only explicit disposition releases the exact lock through the file guard");
      const outcome = JSON.parse(readFileSync(path.join(turnRoot, "outcome.json"), "utf8")); assert.equal(outcome.started, false); assert.equal(outcome.requests, 0);
      assert.deepEqual(readFileSync(budgetFile), budgetBefore); assert.equal(readFileSync(path.join(projectPath, "keep.txt"), "utf8"), "ORIGINAL_UNCHANGED");
    }
    await page.getByRole("button",{name:"生成只读核对草稿",exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('textarea[aria-label="输入任务"]')?.value.includes("核对项目导航和标题"));
    const text=await page.getByLabel("输入任务",{exact:true}).inputValue();
    assert.doesNotMatch(text,/MODEL_PRIVATE/);
    const {state}=await page.evaluate(()=>window.lcodex.request({type:"snapshot"}));
    const fresh=state.chats.find(c=>c.id===state.activeChatId);
    assert.equal(state.chats.length,2);
    assert.equal(fresh.projectId,project.id);
    assert.equal(fresh.provider,"deepseek");
    assert.equal(fresh.mode,"read");
    assert.equal(fresh.execution,"idle");
    assert.equal(fresh.tools.length+fresh.messages.length,0);
    const stale=await page.evaluate(chatId=>window.lcodex.request({type:"prepare-recovery-draft",chatId}),chat.id);
    assert.equal(stale.ok,false);
    await app.close();
    app=await launch();
    page=await app.firstWindow();
    await page.waitForFunction(expected=>document.querySelector('textarea[aria-label="输入任务"]')?.value===expected,text);
    assert.ok(!readFileSync(path.join(root,"chats",fresh.id+".draft")).includes(Buffer.from(text)));
    assert.deepEqual(readFileSync(budgetFile),budgetBefore);
    assert.equal(readFileSync(path.join(projectPath,"keep.txt"),"utf8"),"ORIGINAL_UNCHANGED");
    assert.equal(existsSync(path.join(root,"tasks",fresh.id)),false);
    const followups=page.locator(".project-followups");
    if(modern){
      assert.equal(await followups.count(),0,"Abandoned attempts should stay closed");
    }else{
      await followups.locator("summary").click();
      await followups.getByRole("button",{name:/旧任务未完整启动.*中断待核对/}).click();
      await page.getByRole("button",{name:"只读核对任务记录",exact:true}).waitFor();
      const older=await page.evaluate(()=>window.lcodex.request({type:"snapshot"}));
      assert.equal(older.state.activeChatId,chat.id);
      assert.equal(older.state.busy,false);
      assert.equal(older.state.chats.length,2);
      assert.equal(existsSync(path.join(root,"tasks")),false);
      assert.deepEqual(readFileSync(budgetFile),budgetBefore);
    }
    clean = true;
  } finally { await stopAndCloseDesktop(app); if (clean) run.cleanup(); else console.log("Retained recovery desktop fixture:", path.basename(run.root)); }
});
