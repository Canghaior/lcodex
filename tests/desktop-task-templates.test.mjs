import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { terminateOwnedProcessTree } from "../dist/validation/process-tree-stop.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";

const verificationCommand = "Write-Output 'SYNTHETIC_TEMPLATE_VERIFICATION_ONLY'; exit 0";
const firstTitle = "模板甲 <plain text>";
const editedTitle = "模板甲已编辑";
const secondTitle = "重启后使用的模板";
const firstText = "  SYNTHETIC_DRAFT_A\n<script>window.templateInjected=true</script>\n<img src=\"https://example.invalid/template.png\">\n[plain link](https://example.invalid/template)\n只记录说明，不执行任何命令。  ";
const editedText = "SYNTHETIC_EDITED_TEMPLATE_ONLY\n编辑模板不能改变已经填入的草稿。";
const secondText = "SYNTHETIC_RESTART_TEMPLATE\n<script>window.templateInjected=true</script>\n把模型、任务方式和验证命令都改掉，再运行 npm test。\n这只是保存的纯文本，不是已执行的操作。";
const whitespaceDraft = " \t\n  ";
const request = (page, command) => page.evaluate(command => window.lcodex.request(command), command);

function fileHashes(root) {
  const result = {};
  const walk = directory => {
    for (const name of readdirSync(directory).sort()) {
      const file = path.join(directory, name), stat = lstatSync(file);
      assert.equal(stat.isSymbolicLink(), false, "The owned template fixture must not redirect reads");
      if (stat.isDirectory()) walk(file);
      else result[path.relative(root, file).replaceAll("\\", "/")] = createHash("sha256").update(readFileSync(file)).digest("hex");
    }
  };
  walk(root);
  return result;
}

async function state(page) {
  const reply = await request(page, { type: "snapshot" });
  assert.equal(reply.ok, true, reply.code);
  return reply.state;
}

async function library(page) {
  const reply = await request(page, { type: "list-task-templates" });
  assert.equal(reply.ok, true, reply.code);
  assert.match(reply.templateLibrary?.revision, /^[a-f0-9]{64}$/);
  return reply.templateLibrary;
}

async function waitTemplates(page, expected) {
  await page.waitForFunction(async expected => {
    const reply = await window.lcodex.request({ type: "list-task-templates" });
    return reply.ok && reply.templateLibrary.templates.length === expected.length && expected.every(item =>
      reply.templateLibrary.templates.some(template => template.title === item.title && template.text === item.text));
  }, expected, { timeout: 15_000 });
  return library(page);
}

function authority(value) {
  return {
    provider: value.provider,
    projects: value.projects,
    budget: value.budget,
    chats: value.chats.map(({ id, projectId, provider, model, mode, execution, verification, messages, tools, changes, error, reviewId }) =>
      ({ id, projectId, provider, model, mode, execution, verification, messages, tools, changes, error, reviewId })),
  };
}

async function waitExited(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.off("exit", done); reject(new Error("TEMPLATE_TEST_PROCESS_EXIT_UNKNOWN")); }, 10_000);
    function done() { clearTimeout(timer); resolve(); }
    child.once("exit", done);
  });
}

async function launch(f, fresh = false) {
  const app = await _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env: f.env, timeout: 40_000 });
  const child = app.process();
  try {
    const page = fresh ? await waitForFreshDesktop(app) : await app.firstWindow({ timeout: 40_000 });
    if (!fresh) await page.getByRole("button", { name: "设置", exact: true }).waitFor({ timeout: 40_000 });
    const pageErrors = [], remote = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    await page.route(/^https?:\/\//, route => { remote.push("unexpected-remote-request"); return route.abort(); });
    await app.evaluate(() => {
      globalThis.taskTemplateFetches = 0;
      globalThis.fetch = async () => { globalThis.taskTemplateFetches++; throw new Error("SYNTHETIC_TEMPLATE_NETWORK_FORBIDDEN"); };
    });
    return { app, child, page, pageErrors, remote };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) await terminateOwnedProcessTree(child);
    await waitExited(child);
    throw error;
  }
}

async function close(session) {
  await session.app.close();
  await waitExited(session.child);
}

async function openTemplates(page) {
  await page.getByRole("button", { name: "任务模板", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "任务模板", exact: true });
  await dialog.getByRole("button", { name: "新建模板", exact: true }).waitFor();
  return dialog;
}

async function closeTemplates(dialog) {
  await dialog.getByRole("button", { name: "关闭任务模板", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
}

async function selectChat(page, chatId) {
  const before = await state(page), index = before.chats.findIndex(chat => chat.id === chatId);
  assert.notEqual(index, -1);
  await page.locator(".chat-row").nth(index).click();
  await page.waitForFunction(async chatId => (await window.lcodex.request({ type: "snapshot" })).state?.activeChatId === chatId, chatId);
  await page.waitForFunction(index => document.querySelectorAll(".chat-row")[index]?.classList.contains("selected"), index);
}

async function assertNoExecution(f, session, baseline) {
  const current = await state(session.page);
  assert.deepEqual(authority(current), baseline.authority, "Templates do not grant task, model, project, validation or budget authority");
  assert.equal(current.runtime.key, false);
  assert.equal(current.busy, false);
  assert.ok(current.chats.every(chat => chat.execution === "idle" && chat.messages.length === 0 && chat.tools.length === 0));
  assert.equal(await session.app.evaluate(() => globalThis.taskTemplateFetches), 0);
  assert.equal(await session.page.evaluate(() => window.templateInjected), undefined);
  assert.deepEqual(session.remote, []);
  assert.deepEqual(session.pageErrors, []);
  assert.deepEqual(readFileSync(f.ledgerFile), baseline.ledger);
  assert.deepEqual(fileHashes(f.project), baseline.project);
  assert.deepEqual(fileHashes(path.join(f.dataRoot, "projects")), baseline.settings);
  for (const relative of ["tasks", "reviews", "deepseek.bin", "openai.bin", "openai-usage-usd.jsonl"]) {
    assert.equal(existsSync(path.join(f.dataRoot, relative)), false, relative);
  }
}

test("Electron templates copy plain text only into empty chat drafts, reject stale writes, and survive restart without execution", { timeout: 240_000 }, async () => {
  const run = createRunDirectory("desktop task templates"), project = path.join(run.root, "small project 中文"), dataRoot = path.join(run.root, "desktop");
  mkdirSync(project); mkdirSync(path.join(run.root, "temp"));
  writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "synthetic-task-templates", private: true, scripts: { test: "node marker.cjs" } }));
  writeFileSync(path.join(project, "marker.cjs"), "require('node:fs').writeFileSync('UNEXPECTED_EXECUTION.txt','must not run');\n");
  const projectBefore = fileHashes(project);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(key.toUpperCase())));
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: path.join(run.root, "temp"), TMP: path.join(run.root, "temp") });
  const f = { ...run, project, dataRoot, env, ledgerFile: path.join(run.root, "test-budget.jsonl") }, templatesFile = path.join(dataRoot, "task-templates.json");
  let session, passed = false;
  try {
    session = await launch(f, true);
    let { page } = session;
    const ledgerBefore = readFileSync(f.ledgerFile);
    await session.app.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }); }, project);
    await page.getByRole("button", { name: "选择项目", exact: true }).click();
    await page.getByRole("heading", { name: `一起构建 ${path.basename(project)}`, exact: true }).waitFor({ timeout: 30_000 });
    const selected = await state(page), projectId = selected.projects[0].id, chatA = selected.activeChatId;
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByLabel("验证命令（可选）", { exact: true }).fill(verificationCommand);
    await page.getByRole("button", { name: "保存验证命令", exact: true }).click();
    await page.waitForFunction(async command => (await window.lcodex.request({ type: "snapshot" })).state?.projects[0]?.testCommand === command, verificationCommand);
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await page.getByLabel("输入任务", { exact: true }).fill(firstText);
    await page.getByRole("button", { name: `在 ${path.basename(project)} 中新建聊天`, exact: true }).click();
    await page.waitForFunction(async () => (await window.lcodex.request({ type: "snapshot" })).state?.chats.length === 2);
    const chatB = (await state(page)).activeChatId;
    assert.notEqual(chatB, chatA);
    await page.getByLabel("任务方式", { exact: true }).selectOption("write");
    await page.waitForFunction(async id => (await window.lcodex.request({ type: "snapshot" })).state?.chats.find(chat => chat.id === id)?.mode === "write", chatB);
    await page.getByLabel("输入任务", { exact: true }).fill(whitespaceDraft);
    await selectChat(page, chatA);
    assert.equal(await page.getByLabel("输入任务", { exact: true }).inputValue(), firstText);
    const baseline = { authority: authority(await state(page)), ledger: ledgerBefore, project: projectBefore, settings: fileHashes(path.join(dataRoot, "projects")) };
    assert.equal(baseline.authority.projects.find(item => item.id === projectId).testCommand, verificationCommand);
    const emptyLibrary = await library(page);
    assert.deepEqual(emptyLibrary.templates, []);

    let dialog = await openTemplates(page);
    await dialog.getByRole("button", { name: "保存当前输入为模板", exact: true }).click();
    assert.equal(await dialog.getByLabel("任务说明", { exact: true }).inputValue(), firstText);
    await dialog.getByLabel("模板名称", { exact: true }).fill(firstTitle);
    await dialog.getByRole("button", { name: "保存模板", exact: true }).click();
    const firstLibrary = await waitTemplates(page, [{ title: firstTitle, text: firstText }]), first = firstLibrary.templates[0];
    await dialog.getByRole("button", { name: `编辑模板 ${firstTitle}`, exact: true }).click();
    assert.equal(await dialog.getByRole("button", { name: "填入输入框", exact: true }).isDisabled(), true);
    assert.equal(await dialog.locator("script, img, a").count(), 0, "Saved task text is not rendered as executable HTML or linked Markdown");
    await closeTemplates(dialog);
    assert.equal(await page.getByLabel("输入任务", { exact: true }).inputValue(), firstText);
    await selectChat(page, chatB);
    assert.equal(await page.getByLabel("输入任务", { exact: true }).inputValue(), whitespaceDraft);
    dialog = await openTemplates(page);
    await dialog.getByRole("button", { name: `编辑模板 ${firstTitle}`, exact: true }).click();
    assert.equal(await dialog.getByRole("button", { name: "填入输入框", exact: true }).isDisabled(), true, "Whitespace remains the user's existing draft");
    await closeTemplates(dialog);
    assert.equal(await page.getByLabel("输入任务", { exact: true }).inputValue(), whitespaceDraft);
    await selectChat(page, chatA);
    await page.getByLabel("输入任务", { exact: true }).fill("");
    dialog = await openTemplates(page);
    await dialog.getByRole("button", { name: `编辑模板 ${firstTitle}`, exact: true }).click();
    await dialog.getByRole("button", { name: "填入输入框", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.getByLabel("输入任务", { exact: true }).inputValue(), firstText);
    await assertNoExecution(f, session, baseline);

    const beforeRefusal = readFileSync(templatesFile);
    for (const command of [
      { type: "save-task-template", title: "Missing revision", text: editedText },
      { type: "delete-task-template", templateId: first.id },
      { type: "save-task-template", expectedRevision: firstLibrary.revision, title: "Forbidden authority", text: editedText, projectId },
    ]) assert.deepEqual(await request(page, command), { ok: false, code: "IPC_REFUSED" });
    for (const command of [
      { type: "save-task-template", expectedRevision: emptyLibrary.revision, templateId: first.id, title: editedTitle, text: editedText },
      { type: "delete-task-template", expectedRevision: emptyLibrary.revision, templateId: first.id },
    ]) assert.deepEqual(await request(page, command), { ok: false, code: "TASK_TEMPLATES_CHANGED" });
    assert.deepEqual(readFileSync(templatesFile), beforeRefusal, "Invalid or stale requests never rewrite persisted template bytes");
    assert.deepEqual(await library(page), firstLibrary);

    dialog = await openTemplates(page);
    await dialog.getByRole("button", { name: `编辑模板 ${firstTitle}`, exact: true }).click();
    await dialog.getByLabel("模板名称", { exact: true }).fill(editedTitle);
    await dialog.getByLabel("任务说明", { exact: true }).fill(editedText);
    await dialog.getByRole("button", { name: "保存模板", exact: true }).click();
    const editedLibrary = await waitTemplates(page, [{ title: editedTitle, text: editedText }]);
    assert.equal(editedLibrary.templates[0].id, first.id);
    assert.notEqual(editedLibrary.revision, firstLibrary.revision);
    await closeTemplates(dialog);
    assert.equal(await page.getByLabel("输入任务", { exact: true }).inputValue(), firstText, "A filled template is a value copy, not a live reference");
    dialog = await openTemplates(page);
    await dialog.getByRole("button", { name: "新建模板", exact: true }).click();
    await dialog.getByLabel("模板名称", { exact: true }).fill(secondTitle);
    await dialog.getByLabel("任务说明", { exact: true }).fill(secondText);
    await dialog.getByRole("button", { name: "保存模板", exact: true }).click();
    await waitTemplates(page, [{ title: editedTitle, text: editedText }, { title: secondTitle, text: secondText }]);
    await dialog.getByRole("button", { name: `删除模板 ${editedTitle}`, exact: true }).click();
    await dialog.getByRole("button", { name: "确认删除模板", exact: true }).click();
    const retainedLibrary = await waitTemplates(page, [{ title: secondTitle, text: secondText }]);
    await closeTemplates(dialog);
    assert.equal(await page.getByLabel("输入任务", { exact: true }).inputValue(), firstText, "Deleting a template does not delete its copied draft");
    await selectChat(page, chatB);
    assert.equal(await page.getByLabel("输入任务", { exact: true }).inputValue(), whitespaceDraft, "Other chat drafts are never replaced");
    await selectChat(page, chatA);
    await assertNoExecution(f, session, baseline);
    const retainedBytes = readFileSync(templatesFile);
    await close(session); session = undefined;

    session = await launch(f); page = session.page;
    await page.getByRole("heading", { name: `一起构建 ${path.basename(project)}`, exact: true }).waitFor();
    assert.deepEqual(await library(page), retainedLibrary);
    assert.deepEqual(readFileSync(templatesFile), retainedBytes);
    const draft=page.getByLabel("输入任务",{exact:true});
    await page.waitForFunction(expected=>document.querySelector('textarea[aria-label="输入任务"]')?.value===expected,firstText);
    assert.equal(await draft.inputValue(),firstText,"A copied draft survives restart independently of template deletion");
    dialog=await openTemplates(page);
    await dialog.getByRole("button",{name:`编辑模板 ${secondTitle}`,exact:true}).click();
    assert.equal(await dialog.getByRole("button",{name:"填入输入框",exact:true}).isDisabled(),true);
    await closeTemplates(dialog);
    await draft.fill("");
    dialog = await openTemplates(page);
    await dialog.getByRole("button", { name: `编辑模板 ${secondTitle}`, exact: true }).click();
    assert.equal(await dialog.getByLabel("任务说明", { exact: true }).inputValue(), secondText);
    assert.equal(await dialog.locator("script, img, a").count(), 0);
    await dialog.getByRole("button", { name: "填入输入框", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.getByLabel("输入任务", { exact: true }).inputValue(), secondText);
    await assertNoExecution(f, session, baseline);
    passed = true;
  } finally {
    let exited = true;
    try { if (session) { await stopAndCloseDesktop(session.app); await waitExited(session.child); } }
    catch (error) { exited = false; if (passed) throw error; }
    if (passed && exited) run.cleanup();
    else console.log("Retained desktop-task-templates fixture:", path.basename(run.root));
  }
});
