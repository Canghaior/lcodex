import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import electronPath from "electron";
import { _electron } from "playwright-core";
import { readOutcomeTaskConfig } from "../dist/src/main/engine/task-config.js";
import { snapshot } from "../dist/validation/fixtures.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";

const request = (page, command) => page.evaluate(value => window.lcodex.request(value), command);
async function checked(page, command) {
  const reply = await request(page, command);
  assert.equal(reply.ok, true, reply.code);
  return reply;
}
async function waitForTask(page, chatId) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const { state } = await checked(page, { type: "snapshot" });
    const chat = state.chats.find(item => item.id === chatId);
    if (!state.busy && chat && ["ended", "failed", "stopped", "reconcile"].includes(chat.execution)) return chat;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("WORKSPACE_TASK_DID_NOT_SETTLE");
}

test("desktop saves the explicit package with CAS and freezes original package identity in attempted write tasks", { timeout: 180_000 }, async () => {
  const run = createRunDirectory("desktop workspace selection"), project = path.join(run.root, "workspace 选择");
  const packageA = path.join(project, "packages/a"), held = path.join(run.root, "held original A"), replacement = path.join(run.root, "untouched replacement A");
  const rootManifest = path.join(project, "package.json"), dataRoot = path.join(run.root, "desktop"), ledger = path.join(run.root, "test-budget.jsonl");
  const originalManifest = JSON.stringify({ name: "workspace-fixture", workspaces: ["packages/a", "packages/b"] });
  mkdirSync(path.join(run.root, "temp"));
  for (const name of ["a", "b"]) {
    const directory = path.join(project, "packages", name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: `fixture-${name}`, scripts: { test: "node --test" } }));
    writeFileSync(path.join(directory, "index.mjs"), `export const packageName = '${name}';\n`);
  }
  writeFileSync(rootManifest, originalManifest);
  const original = snapshot(project), aBefore = snapshot(packageA);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(key.toUpperCase())));
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: path.join(run.root, "temp"), TMP: path.join(run.root, "temp") });
  const launch = () => _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env });
  const blockModel = app => app.evaluate(() => {
    globalThis.workspaceSelectionRequests = 0;
    globalThis.fetch = async () => { globalThis.workspaceSelectionRequests++; throw new Error("SYNTHETIC_WORKSPACE_NETWORK_FORBIDDEN"); };
  });
  let app, passed = false;
  try {
    app = await launch(); let page = await waitForFreshDesktop(app); await blockModel(app);
    const ledgerBefore = readFileSync(ledger);
    await app.evaluate(({ dialog }, root) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] }); }, project);
    await page.getByRole("button", { name: "选择项目", exact: true }).click();
    await page.getByRole("heading", { name: `一起构建 ${path.basename(project)}`, exact: true }).waitFor();
    const { state: selected } = await checked(page, { type: "snapshot" });
    const projectId = selected.projects[0].id, firstChat = selected.activeChatId;
    const choiceFile = path.join(dataRoot, "projects", `${projectId}.workspace-choice.json`);
    const originalCommand = "Write-Output 'SAVED_COMMAND_BYTES'; exit 0";
    await checked(page, { type: "set-test-command", projectId, command: originalCommand, expectedRevision: selected.projects[0].settingsRevision });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "检查项目", exact: true }).click();
    await page.getByRole("button", { name: "识别工作区子包", exact: true }).click();
    const optionA = page.getByRole("radio", { name: "选择子包 packages/a", exact: true });
    await optionA.waitFor();
    assert.equal(await optionA.isChecked(), false);
    assert.equal(existsSync(choiceFile), false, "Inspection alone creates no selection side file");
    const prior = (await checked(page, { type: "inspect-project-workspaces", projectId })).projectWorkspaces;
    assert.equal(prior.selection.current, null);
    await optionA.check();
    await page.getByRole("button", { name: "保存子包选择", exact: true }).click();
    const saved = page.getByRole("region", { name: "已保存子包选择", exact: true });
    await saved.getByText("packages/a", { exact: true }).waitFor();
    const savedBytes = readFileSync(choiceFile);
    const savedView = (await checked(page, { type: "inspect-project-workspaces", projectId })).projectWorkspaces.selection;
    assert.deepEqual(savedView.current, { relative: "packages/a", name: "fixture-a", sourceRevision: prior.report.sourceRevision });
    assert.doesNotMatch(JSON.stringify(savedView), /rootIdentity|identity|canonicalRoot/);
    assert.notEqual(savedView.revision, prior.selection.revision);
    const requestedB = { relative: "packages/b", sourceRevision: prior.report.sourceRevision };
    assert.deepEqual(await request(page, { type: "set-project-workspace", projectId, expectedRevision: prior.selection.revision, selection: requestedB }),
      { ok: false, code: "WORKSPACE_SELECTION_CHANGED" });
    writeFileSync(rootManifest, JSON.stringify({ name: "fixture-changed", workspaces: ["packages/a", "packages/b"] }));
    assert.deepEqual(await request(page, { type: "set-project-workspace", projectId, expectedRevision: savedView.revision, selection: requestedB }),
      { ok: false, code: "WORKSPACE_SELECTION_SOURCE_CHANGED" });
    assert.deepEqual(readFileSync(choiceFile), savedBytes);
    writeFileSync(rootManifest, originalManifest);
    assert.deepEqual(snapshot(project), original);
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();

    await app.close(); app = await launch(); page = await app.firstWindow(); await blockModel(app);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "检查项目", exact: true }).click();
    await page.getByRole("region", { name: "已保存子包选择", exact: true }).getByText("packages/a", { exact: true }).waitFor();
    assert.equal(await page.getByLabel("验证命令（可选）", { exact: true }).inputValue(), originalCommand);
    assert.deepEqual(readFileSync(choiceFile), savedBytes);
    await checked(page, { type: "confirm-price", provider: "deepseek" });
    await checked(page, { type: "set-key", provider: "deepseek", key: "sk-synthetic-workspace-selection-only" });
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();

    renameSync(packageA, held); mkdirSync(packageA);
    for (const filename of Object.keys(aBefore)) writeFileSync(path.join(packageA, filename), readFileSync(path.join(held, filename)), { flag: "wx" });
    assert.deepEqual(snapshot(project), original, "Replacement A must be identical by bytes");
    async function attempt(chatId, code) {
      await checked(page, { type: "set-mode", chatId, mode: "write" });
      await checked(page, { type: "send", chatId, text: "检查已保存子包的任务配置。" });
      const chat = await waitForTask(page, chatId);
      assert.equal(chat.execution, "failed"); assert.equal(chat.error, code);
      assert.deepEqual(chat.tools, []); assert.deepEqual(chat.changes, []);
      const folder = path.join(dataRoot, "tasks", chatId), outcome = JSON.parse(readFileSync(path.join(folder, "outcome.json"), "utf8"));
      const task = JSON.parse(readFileSync(path.join(folder, "task.json"), "utf8"));
      assert.equal(outcome.started, false); assert.equal(outcome.requests, 0);
      const evidence = readOutcomeTaskConfig(task.runRoot, outcome);
      assert.equal(evidence.snapshot.version, 2);
      assert.equal(evidence.snapshot.verification.command, originalCommand);
      assert.equal(evidence.snapshot.workspaceChoice.scope.relative, "packages/a");
      assert.equal(evidence.snapshot.workspaceChoice.sourceRevision, prior.report.sourceRevision);
      assert.match(evidence.snapshot.workspaceChoice.rootIdentity, /^[a-f0-9]{40}$/);
      assert.match(evidence.snapshot.workspaceChoice.scope.identity, /^[a-f0-9]{40}$/);
      return { file: path.join(task.runRoot, "task-config.json"), bytes: evidence.bytes, choice: evidence.snapshot.workspaceChoice };
    }
    const refused = await attempt(firstChat, "WORKSPACE_SELECTION_SOURCE_CHANGED");
    assert.deepEqual(snapshot(held), aBefore); assert.deepEqual(snapshot(project), original);
    renameSync(packageA, replacement); renameSync(held, packageA);
    assert.deepEqual(snapshot(replacement), aBefore);
    const second = (await checked(page, { type: "new-chat", projectId })).state.activeChatId;
    const gated = await attempt(second, "PROJECT_SCOPE_UNSUPPORTED");
    assert.deepEqual(gated.choice, refused.choice);

    // Removing the declaration should not strand the user's saved setting.
    writeFileSync(rootManifest, JSON.stringify({ name: "workspace-fixture" }));
    const afterExternalChange = snapshot(project);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "检查项目", exact: true }).click();
    await page.getByRole("button", { name: "清除已保存选择", exact: true }).click();
    await page.getByRole("button", { name: "确认清除子包选择", exact: true }).click();
    await page.getByRole("button", { name: "清除已保存选择", exact: true }).waitFor({ state: "hidden" });
    const cleared = (await checked(page, { type: "inspect-project", projectId })).projectWorkspaceSelection.selection;
    assert.equal(cleared.current, null); assert.notEqual(cleared.revision, savedView.revision);
    for (const item of [refused, gated]) assert.equal(readFileSync(item.file, "utf8"), item.bytes);
    assert.deepEqual(snapshot(project), afterExternalChange); assert.deepEqual(snapshot(replacement), aBefore);
    assert.deepEqual(readFileSync(ledger), ledgerBefore);
    assert.equal(await app.evaluate(() => globalThis.workspaceSelectionRequests), 0);
    passed = true;
  } finally {
    await stopAndCloseDesktop(app);
    if (passed) run.cleanup(); else console.log("Retained synthetic workspace selection:", path.basename(run.root));
  }
});
