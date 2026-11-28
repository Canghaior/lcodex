import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import electronPath from "electron";
import { _electron } from "playwright-core";
import { snapshot } from "../dist/validation/fixtures.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";

const request = (page, command) => page.evaluate(value => window.lcodex.request(value), command);
async function checked(page, command) {
  const reply = await request(page, command);
  assert.equal(reply.ok, true, reply.code);
  return reply;
}
async function settledChat(page, chatId) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const { state } = await checked(page, { type: "snapshot" });
    const chat = state.chats.find(item => item.id === chatId);
    if (!state.busy && chat && ["ended", "failed", "reconcile", "stopped"].includes(chat.execution)) return chat;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("WORKSPACE_PREFLIGHT_DID_NOT_SETTLE");
}

test("desktop discovers only the registered npm workspace and never executes its scripts or authorizes writes", { timeout: 180_000 }, async () => {
  const run = createRunDirectory("desktop npm workspace discovery"), project = path.join(run.root, "npm 工作区");
  const api = path.join(project, "packages/api"), site = path.join(project, "packages/site");
  mkdirSync(api, { recursive: true }); mkdirSync(site, { recursive: true }); mkdirSync(path.join(run.root, "temp"));
  const scriptMarker = "SYNTHETIC_WORKSPACE_SCRIPT_NOT_RUN_OR_RETURNED", dependencyMarker = "SYNTHETIC_WORKSPACE_DEPENDENCY_NOT_RETURNED";
  const rootManifest = path.join(project, "package.json");
  writeFileSync(rootManifest, JSON.stringify({ name: "workspace-fixture", private: true, workspaces: ["packages/api", "packages/site"] }));
  writeFileSync(path.join(api, "package.json"), JSON.stringify({ name: "@fixture/api", scripts: { test: `node ./test.mjs ${scriptMarker}` } }));
  writeFileSync(path.join(api, "test.mjs"), `import {writeFileSync} from 'node:fs'; writeFileSync('script-marker.txt', '${scriptMarker}');\n`);
  writeFileSync(path.join(site, "package.json"), JSON.stringify({ name: "@fixture/site", dependencies: { fixture: `https://example.invalid/${dependencyMarker}` } }));
  writeFileSync(path.join(site, "index.mjs"), "export const answer = 42;\n");
  const original = snapshot(project), ledgerFile = path.join(run.root, "test-budget.jsonl"), recordedCommand = "Write-Output 'USER_SAVED_VERIFICATION'; exit 0";
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(key.toUpperCase())));
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: path.join(run.root, "temp"), TMP: path.join(run.root, "temp") });
  let app, passed = false;
  try {
    app = await _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env });
    const page = await waitForFreshDesktop(app);
    await app.evaluate(() => {
      globalThis.workspaceDiscoveryCalls = 0;
      globalThis.fetch = async () => { globalThis.workspaceDiscoveryCalls++; throw new Error("SYNTHETIC_WORKSPACE_NETWORK_FORBIDDEN"); };
    });
    const ledgerBefore = readFileSync(ledgerFile);
    await app.evaluate(({ dialog }, root) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] }); }, project);
    await page.getByRole("button", { name: "选择项目", exact: true }).click();
    await page.getByRole("heading", { name: `一起构建 ${path.basename(project)}`, exact: true }).waitFor();
    const { state: selected } = await checked(page, { type: "snapshot" });
    const { id: projectId, settingsRevision } = selected.projects[0];
    const chatId = selected.activeChatId;
    await checked(page, { type: "set-test-command", projectId, command: recordedCommand, expectedRevision: settingsRevision });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const identify = page.getByRole("button", { name: "识别工作区子包", exact: true });
    assert.equal(await identify.count(), 0);
    await page.getByRole("button", { name: "检查项目", exact: true }).click();
    await identify.click();
    const panel = page.getByRole("region", { name: "工作区子包识别结果", exact: true });
    await panel.getByText("packages/api", { exact: true }).waitFor();
    await panel.getByText("packages/site", { exact: true }).waitFor();
    const visible = await panel.innerText();
    assert.match(visible, /已声明 test 脚本/); assert.match(visible, /未声明 test 脚本/);
    assert.equal(visible.includes(scriptMarker) || visible.includes(dependencyMarker), false);
    assert.equal(await page.getByLabel("验证命令（可选）", { exact: true }).inputValue(), recordedCommand);

    const discovered = await checked(page, { type: "inspect-project-workspaces", projectId });
    assert.equal(discovered.projectWorkspaces.projectId, projectId);
    assert.equal(discovered.projectWorkspaces.report.status, "available");
    assert.match(discovered.projectWorkspaces.report.sourceRevision, /^[a-f0-9]{64}$/);
    assert.deepEqual(discovered.projectWorkspaces.report.packages, [
      { relative: "packages/api", name: "@fixture/api", hasTest: true, hasDeclaredDependencies: false },
      { relative: "packages/site", name: "@fixture/site", hasTest: false, hasDeclaredDependencies: true },
    ]);
    assert.equal(JSON.stringify(discovered.projectWorkspaces).includes(project), false);
    assert.deepEqual(await request(page, { type: "inspect-project-workspaces", projectId, path: "../outside" }), { ok: false, code: "IPC_REFUSED" });
    assert.deepEqual(await request(page, { type: "inspect-project-workspaces", projectId: randomUUID() }), { ok: false, code: "PROJECT_NOT_FOUND" });
    assert.deepEqual(snapshot(project), original);
    assert.deepEqual(readFileSync(ledgerFile), ledgerBefore);
    assert.equal(await app.evaluate(() => globalThis.workspaceDiscoveryCalls), 0);

    // A malformed declaration remains a workspace-shaped project. It cannot
    // go around the existing write gate by changing to a falsey JSON value.
    writeFileSync(rootManifest, JSON.stringify({ name: "workspace-fixture", private: true, workspaces: null }));
    const beforeRejectedTask = snapshot(project);
    await checked(page, { type: "confirm-price", provider: "deepseek" });
    await checked(page, { type: "set-key", provider: "deepseek", key: "sk-synthetic-workspace-no-network" });
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await checked(page, { type: "set-mode", chatId, mode: "write" });
    await checked(page, { type: "send", chatId, text: "当前只检查原工作区，禁止执行子包修改。" });
    const chat = await settledChat(page, chatId);
    assert.equal(chat.execution, "failed");
    assert.equal(chat.error, "PROJECT_SCOPE_UNSUPPORTED");
    assert.deepEqual(chat.tools, []);
    assert.deepEqual(chat.changes, []);
    const outcome = JSON.parse(readFileSync(path.join(run.root, "desktop/tasks", chatId, "outcome.json"), "utf8"));
    assert.equal(outcome.started, false); assert.equal(outcome.requests, 0);
    assert.deepEqual(snapshot(project), beforeRejectedTask);
    assert.deepEqual(readFileSync(ledgerFile), ledgerBefore);
    assert.equal(await app.evaluate(() => globalThis.workspaceDiscoveryCalls), 0);
    passed = true;
  } finally {
    await stopAndCloseDesktop(app);
    if (passed) run.cleanup(); else console.log("Retained synthetic workspace discovery:", path.basename(run.root));
  }
});
