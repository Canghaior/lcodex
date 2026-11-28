import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { terminateOwnedProcessTree } from "../dist/validation/process-tree-stop.js";
import { newChat } from "../dist/src/main/projects/projects.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";

const defaultCommand = "npm.cmd test; exit $LASTEXITCODE";
const secondCommand = "Write-Output 'SYNTHETIC_SETTINGS_ONLY'; exit 0";
const snapshot = page => page.evaluate(() => window.lcodex.request({ type: "snapshot" }));
const request = (page, command) => page.evaluate(command => window.lcodex.request(command), command);

function fileHashes(root) {
  const result = {};
  const walk = directory => {
    for (const name of readdirSync(directory).sort()) {
      const file = path.join(directory, name), stat = lstatSync(file), relative = path.relative(root, file).replaceAll("\\", "/");
      assert.equal(stat.isSymbolicLink(), false, "A settings fixture must not redirect filesystem checks");
      if (stat.isDirectory()) { result[`${relative}/`] = "directory"; walk(file); }
      else result[relative] = createHash("sha256").update(readFileSync(file)).digest("hex");
    }
  };
  walk(root);
  return result;
}

function fixture(name, legacyCommand) {
  const run = createRunDirectory(name), project = path.join(run.root, "small project 中文"), dataRoot = path.join(run.root, "desktop");
  mkdirSync(project); mkdirSync(path.join(run.root, "temp"));
  writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "synthetic-settings", private: true, scripts: { test: "node marker.cjs" } }));
  writeFileSync(path.join(project, "marker.cjs"), "require('node:fs').writeFileSync('UNEXPECTED_EXECUTION.txt', 'must not run');\n");
  writeFileSync(path.join(project, "README.md"), "npm test\nSettings fixture: do not run project scripts.\n");
  writeFileSync(path.join(project, ".env"), "FIXTURE_SECRET=SYNTHETIC_SETTINGS_SECRET\n");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(key.toUpperCase())));
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: path.join(run.root, "temp"), TMP: path.join(run.root, "temp") });
  let projectId;
  if (legacyCommand !== undefined) {
    projectId = randomUUID();
    mkdirSync(path.join(dataRoot, "chats"), { recursive: true });
    const storedProject = { id: projectId, name: path.basename(project), path: project, files: ["package.json", "marker.cjs", "README.md"], excluded: 1, testCommand: legacyCommand };
    const chat = newChat(projectId);
    writeFileSync(path.join(dataRoot, "chats", `${chat.id}.json`), JSON.stringify(chat));
    writeFileSync(path.join(dataRoot, "workspace.json"), JSON.stringify({ version: 2, projects: [storedProject], chats: [chat], activeChatId: chat.id }));
  }
  return { ...run, project, dataRoot, env, projectId, baseline: fileHashes(project), ledgerFile: path.join(run.root, "test-budget.jsonl") };
}

async function waitExited(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.off("exit", done); reject(new Error("SETTINGS_TEST_PROCESS_EXIT_UNKNOWN")); }, 10_000);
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
      globalThis.projectSettingsFetches = 0;
      globalThis.fetch = async () => { globalThis.projectSettingsFetches++; throw new Error("SYNTHETIC_SETTINGS_NETWORK_FORBIDDEN"); };
    });
    return { app, child, page, pageErrors, remote };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) await terminateOwnedProcessTree(child);
    await waitExited(child);
    throw error;
  }
}

async function close(session) {
  if (!session) return;
  await session.app.close();
  await waitExited(session.child);
}

async function finishFixture(f, session, passed) {
  try {
    if (session && session.child.exitCode === null && session.child.signalCode === null) await stopAndCloseDesktop(session.app);
    if (session) await waitExited(session.child);
  } catch (error) {
    console.log("Retained desktop-project-settings fixture; owned process exit was not confirmed:", path.basename(f.root));
    if (passed) throw error;
    return; // Preserve the original failed assertion; never clean an active fixture.
  }
  if (passed) f.cleanup(); else console.log("Retained desktop-project-settings fixture:", path.basename(f.root));
}

function storedProject(f, id) {
  return JSON.parse(readFileSync(path.join(f.dataRoot, "workspace.json"), "utf8")).projects.find(project => project.id === id);
}

function settingsDisk(f) {
  const directory = path.join(f.dataRoot, "projects");
  return {
    workspace: readFileSync(path.join(f.dataRoot, "workspace.json")),
    projects: existsSync(directory) ? fileHashes(directory) : null,
  };
}

async function selectedProject(page, id) {
  const reply = await snapshot(page);
  assert.equal(reply.ok, true, reply.code);
  const project = reply.state.projects.find(project => project.id === id);
  assert.ok(project);
  return project;
}

function revision(project) {
  assert.equal(project.settingsError, undefined);
  assert.equal(typeof project.settingsRevision, "string");
  assert.ok(project.settingsRevision.length > 0);
  return project.settingsRevision;
}

async function waitCommand(page, id, command, previousRevision) {
  await page.waitForFunction(async ({ id, command, previousRevision }) => {
    const reply = await window.lcodex.request({ type: "snapshot" });
    const project = reply.ok && reply.state.projects.find(project => project.id === id);
    return project && project.testCommand === command && typeof project.settingsRevision === "string" &&
      project.settingsRevision !== previousRevision && project.settingsError === undefined;
  }, { id, command, previousRevision }, { timeout: 20_000 });
  return selectedProject(page, id);
}

async function noExecution(f, session, ledgerBefore) {
  const reply = await snapshot(session.page);
  assert.equal(reply.ok, true); assert.equal(reply.state.runtime.key, false); assert.equal(reply.state.busy, false);
  assert.ok(reply.state.chats.every(chat => chat.execution === "idle" && chat.messages.length === 0 && chat.tools.length === 0));
  assert.equal(await session.app.evaluate(() => globalThis.projectSettingsFetches), 0);
  assert.deepEqual(session.remote, []); assert.deepEqual(session.pageErrors, []);
  assert.deepEqual(fileHashes(f.project), f.baseline); assert.deepEqual(readFileSync(f.ledgerFile), ledgerBefore);
  for (const relative of ["tasks", "reviews", "deepseek.bin", "openai.bin", "openai-usage-usd.jsonl"]) assert.equal(existsSync(path.join(f.dataRoot, relative)), false, relative);
  assert.equal(existsSync(path.join(f.project, "UNEXPECTED_EXECUTION.txt")), false);
}

test("desktop settings support one empty legacy save, explicit UI CAS, clear/ABA refusal and stable restart without a key", { timeout: 240_000 }, async () => {
  const f = fixture("desktop settings CAS");
  let session, passed = false;
  try {
    session = await launch(f, true);
    const ledgerBefore = readFileSync(f.ledgerFile);
    await session.app.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }); }, f.project);
    await session.page.getByRole("button", { name: "选择项目", exact: true }).click();
    await session.page.getByRole("heading", { name: `一起构建 ${path.basename(f.project)}`, exact: true }).waitFor({ timeout: 30_000 });
    const initial = await snapshot(session.page);
    assert.equal(initial.ok, true);
    const id = initial.state.projects[0].id;
    const emptyRevision = revision(initial.state.projects[0]), sidecar = path.join(f.dataRoot, "projects", `${id}.json`);
    assert.equal(existsSync(sidecar), false); assert.equal(storedProject(f, id).validationSettingsId, undefined);
    assert.equal(initial.state.projects[0].testCommand ?? "", "");

    // A pristine empty project retains the old harness bootstrap. This cannot
    // become a second unversioned write after the settings identity is created.
    const first = await request(session.page, { type: "set-test-command", projectId: id, command: `  ${defaultCommand}\r\n` });
    assert.equal(first.ok, true, first.code);
    const firstProject = first.state.projects.find(project => project.id === id), firstRevision = revision(firstProject);
    assert.equal(firstProject.testCommand, defaultCommand); assert.notEqual(firstRevision, emptyRevision);
    assert.equal(existsSync(sidecar), true); assert.equal(typeof storedProject(f, id).validationSettingsId, "string");
    assert.equal(storedProject(f, id).testCommand, defaultCommand, "The workspace keeps the compatibility mirror of the current command");
    assert.equal(JSON.parse(readFileSync(sidecar, "utf8")).originalCommand, null, "The originally absent value is archived separately");

    // Refresh the real renderer after the direct compatibility call; otherwise
    // an old React snapshot would intentionally represent a stale editor.
    await session.page.reload();
    await session.page.getByRole("button", { name: "设置", exact: true }).waitFor({ timeout: 40_000 });
    await session.page.getByRole("button", { name: "设置", exact: true }).click();
    const input = session.page.getByLabel("验证命令（可选）", { exact: true });
    assert.equal(await input.inputValue(), defaultCommand);
    await input.fill(`  ${secondCommand}\n`);
    await session.page.getByRole("button", { name: "保存验证命令", exact: true }).click();
    const second = await waitCommand(session.page, id, secondCommand, firstRevision);
    let secondRevision = revision(second);
    await session.page.waitForFunction(command => document.querySelector("#test-command")?.value === command, secondCommand);
    for (const command of [
      { type: "set-test-command", projectId: id, command: "STALE_WRITE", expectedRevision: firstRevision },
      { type: "set-test-command", projectId: id, command: "UNVERSIONED_WRITE" },
    ]) {
      const before = settingsDisk(f);
      assert.deepEqual(await request(session.page, command), { ok: false, code: "PROJECT_SETTINGS_CHANGED" });
      assert.deepEqual(settingsDisk(f), before, "Refusal neither changes authoritative bytes nor leaves a temporary file");
      const current = await selectedProject(session.page, id);
      assert.equal(current.testCommand, secondCommand); assert.equal(revision(current), secondRevision);
    }

    // Keep an actual unsaved editor based on revision B, while another request
    // saves C. The UI must not silently rebase its draft onto C before saving.
    const staleDraft = "Write-Output 'SYNTHETIC_STALE_EDITOR_DRAFT'; exit 0";
    const newerCommand = "Write-Output 'SYNTHETIC_NEWER_SETTINGS'; exit 0";
    await input.fill(staleDraft);
    const newer = await request(session.page, { type: "set-test-command", projectId: id, command: newerCommand, expectedRevision: secondRevision });
    assert.equal(newer.ok, true, newer.code);
    const newerRevision = revision(newer.state.projects.find(project => project.id === id)), beforeEditorRefusal = settingsDisk(f);
    await session.page.getByRole("button", { name: "保存验证命令", exact: true }).click();
    await session.page.getByRole("alert").filter({ hasText: "保存前验证设置已变化" }).waitFor();
    assert.equal(await input.inputValue(), staleDraft, "A stale editor retains the user's draft after rejection");
    assert.equal(await session.page.getByRole("button", { name: "保存验证命令", exact: true }).isDisabled(), true);
    assert.deepEqual(settingsDisk(f), beforeEditorRefusal);
    assert.equal((await selectedProject(session.page, id)).testCommand, newerCommand);
    await session.page.getByRole("button", { name: "放弃草稿并重新读取", exact: true }).click();
    await session.page.waitForFunction(command => document.querySelector("#test-command")?.value === command, newerCommand);
    assert.deepEqual(settingsDisk(f), beforeEditorRefusal, "Explicit reload discards the draft without another settings write");
    await session.page.getByRole("button", { name: "关闭提示", exact: true }).click();
    await input.fill(secondCommand);
    await session.page.getByRole("button", { name: "保存验证命令", exact: true }).click();
    secondRevision = revision(await waitCommand(session.page, id, secondCommand, newerRevision));
    await session.page.waitForFunction(command => document.querySelector("#test-command")?.value === command, secondCommand);

    const clear = await request(session.page, { type: "set-test-command", projectId: id, command: " \r\n\t", expectedRevision: secondRevision });
    assert.equal(clear.ok, true, clear.code);
    const cleared = clear.state.projects.find(project => project.id === id), clearRevision = revision(cleared);
    assert.equal(cleared.testCommand, ""); assert.notEqual(clearRevision, emptyRevision);
    for (const expectedRevision of [undefined, emptyRevision, secondRevision]) {
      const before = settingsDisk(f);
      assert.deepEqual(await request(session.page, { type: "set-test-command", projectId: id, command: defaultCommand,
        ...(expectedRevision === undefined ? {} : { expectedRevision }) }), { ok: false, code: "PROJECT_SETTINGS_CHANGED" });
      assert.deepEqual(settingsDisk(f), before, "Clearing does not restore the one-time legacy exception");
    }
    const restored = await request(session.page, { type: "set-test-command", projectId: id, command: secondCommand, expectedRevision: clearRevision });
    assert.equal(restored.ok, true, restored.code);
    const restoredRevision = revision(restored.state.projects.find(project => project.id === id));
    assert.notEqual(restoredRevision, secondRevision, "Returning to the same command must not revive an old revision token");
    const beforeOldSecond = settingsDisk(f);
    assert.deepEqual(await request(session.page, { type: "set-test-command", projectId: id, command: "ABA_STALE_WRITE", expectedRevision: secondRevision }), { ok: false, code: "PROJECT_SETTINGS_CHANGED" });
    assert.deepEqual(settingsDisk(f), beforeOldSecond);
    await noExecution(f, session, ledgerBefore);

    await close(session); session = undefined;
    session = await launch(f);
    const reopened = await selectedProject(session.page, id);
    assert.equal(reopened.testCommand, secondCommand); assert.equal(revision(reopened), restoredRevision);
    assert.equal(storedProject(f, id).testCommand, secondCommand);
    assert.equal(JSON.parse(readFileSync(sidecar, "utf8")).originalCommand, null);
    await session.page.getByRole("button", { name: "设置", exact: true }).click();
    assert.equal(await session.page.getByLabel("验证命令（可选）", { exact: true }).inputValue(), secondCommand);
    await noExecution(f, session, ledgerBefore);
    passed = true;
  } finally {
    await finishFixture(f, session, passed);
  }
});

test("legacy settings remain untouched until an explicit versioned save and a missing migrated sidecar is never reimported", { timeout: 300_000 }, async () => {
  const legacyCommand = " \nWrite-Output 'SYNTHETIC_LEGACY_ONLY'; exit 0\r\n ", f = fixture("desktop settings legacy", legacyCommand), id = f.projectId;
  const sidecar = path.join(f.dataRoot, "projects", `${id}.json`), heldSidecar = `${sidecar}.fixture-held`;
  const originalWorkspace = readFileSync(path.join(f.dataRoot, "workspace.json"));
  let session, passed = false;
  try {
    session = await launch(f);
    const ledgerBefore = readFileSync(f.ledgerFile), initial = await selectedProject(session.page, id), legacyRevision = revision(initial);
    assert.equal(initial.testCommand, legacyCommand); assert.equal(existsSync(sidecar), false);
    assert.equal(storedProject(f, id).validationSettingsId, undefined);
    assert.deepEqual(readFileSync(path.join(f.dataRoot, "workspace.json")), originalWorkspace, "Viewing a legacy project does not migrate settings");
    const beforeUnversioned = settingsDisk(f);
    assert.deepEqual(await request(session.page, { type: "set-test-command", projectId: id, command: defaultCommand }), { ok: false, code: "PROJECT_SETTINGS_CHANGED" });
    assert.deepEqual(settingsDisk(f), beforeUnversioned, "A nonempty legacy command needs a user-observed revision even on its first save");

    await session.page.getByRole("button", { name: "设置", exact: true }).click();
    const input = session.page.getByLabel("验证命令（可选）", { exact: true });
    assert.equal(await input.inputValue(), legacyCommand.replace(/\r\n?/g, "\n"), "Textarea DOM normalizes line endings; the stored legacy bytes remain exact");
    await input.fill(`  ${defaultCommand}\n`);
    await session.page.getByRole("button", { name: "保存验证命令", exact: true }).click();
    const migrated = await waitCommand(session.page, id, defaultCommand, legacyRevision), savedRevision = revision(migrated);
    assert.equal(existsSync(sidecar), true);
    const marked = storedProject(f, id), settingsId = marked.validationSettingsId;
    assert.equal(typeof settingsId, "string"); assert.ok(settingsId.length > 0);
    assert.equal(marked.testCommand, defaultCommand, "The workspace mirror remains compatible with existing readers");
    assert.equal(JSON.parse(readFileSync(sidecar, "utf8")).originalCommand, legacyCommand, "The exact original legacy value survives as migration evidence");
    await noExecution(f, session, ledgerBefore);

    await close(session); session = undefined;
    session = await launch(f);
    const reopened = await selectedProject(session.page, id);
    assert.equal(reopened.testCommand, defaultCommand); assert.equal(revision(reopened), savedRevision);
    assert.equal(storedProject(f, id).testCommand, defaultCommand); assert.equal(storedProject(f, id).validationSettingsId, settingsId);
    assert.equal(JSON.parse(readFileSync(sidecar, "utf8")).originalCommand, legacyCommand);
    await noExecution(f, session, ledgerBefore);
    await close(session); session = undefined;

    // Move only this generated fixture's exact sidecar, after its owned desktop
    // process exited. Keep the original bytes available for failure diagnosis.
    assert.equal(path.dirname(sidecar), path.join(f.dataRoot, "projects"));
    assert.equal(path.relative(f.root, sidecar).startsWith(".."), false);
    assert.equal(lstatSync(sidecar).isSymbolicLink(), false);
    const healthySidecar = readFileSync(sidecar);
    assert.equal(existsSync(heldSidecar), false); renameSync(sidecar, heldSidecar);
    const beforeMissing = settingsDisk(f);
    session = await launch(f);
    const missing = await selectedProject(session.page, id);
    assert.equal(missing.settingsError, "PROJECT_SETTINGS_RECONCILE_REQUIRED");
    assert.equal(existsSync(sidecar), false);
    assert.equal(storedProject(f, id).testCommand, defaultCommand); assert.equal(storedProject(f, id).validationSettingsId, settingsId);
    assert.deepEqual(await request(session.page, { type: "set-test-command", projectId: id, command: secondCommand, expectedRevision: savedRevision }),
      { ok: false, code: "PROJECT_SETTINGS_RECONCILE_REQUIRED" });
    assert.deepEqual(settingsDisk(f), beforeMissing, "Missing migrated settings cannot be recreated from the stale legacy mirror");
    assert.deepEqual(readFileSync(heldSidecar), healthySidecar);
    await noExecution(f, session, ledgerBefore);
    await close(session); session = undefined;
    assert.equal(existsSync(sidecar), false); renameSync(heldSidecar, sidecar);
    assert.deepEqual(readFileSync(sidecar), healthySidecar);
    passed = true;
  } finally {
    await finishFixture(f, session, passed);
  }
});
