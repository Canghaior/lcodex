import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { snapshot } from "../dist/validation/fixtures.js";
import { readOutcomeTaskConfig } from "../dist/src/main/engine/task-config.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";

const command = "npm.cmd run test --workspace=./packages/a; exit $LASTEXITCODE";
const key = "sk-synthetic-desktop-workspace-write-not-a-real-key";
const beforeSource = "export const total = (price, quantity) => price;\n";
const afterSource = "export const total = (price, quantity) => price * quantity;\n";
const addedOne = "export const addedOne = 'WORKSPACE_ADDED_ONE';\n";
const addedTwo = "export const addedTwo = 'WORKSPACE_ADDED_TWO';\n";
const changes = ["packages/a/added-one.mjs", "packages/a/index.mjs", "packages/a/nested/added-two.mjs", "packages/a/obsolete.txt"];
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const canonical = value => realpathSync.native(value).replace(/^\\\\\?\\/, "");
const request = (page, value) => page.evaluate(value => window.lcodex.request(value), value);
async function checked(page, value) {
  const reply = await request(page, value); assert.equal(reply.ok, true, reply.code); return reply;
}
async function until(read, done, timeout, code) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await read(); if (done(value)) return value; await delay(100); }
  throw new Error(code);
}
async function finished(page, chatId) {
  const reply = await until(() => checked(page, { type: "snapshot" }), value => !value.state.busy &&
    ["ended", "failed", "stopped", "reconcile"].includes(value.state.chats.find(item => item.id === chatId)?.execution), 210_000, "WORKSPACE_TASK_DID_NOT_END");
  return reply.state.chats.find(item => item.id === chatId);
}
function captureHashes(captured) {
  const result = {};
  for (const file of captured.files) {
    assert.equal(Object.hasOwn(result, file.relative), false);
    assert.equal(digest(Buffer.from(file.base64, "base64")), file.sha256); result[file.relative] = file.sha256;
  }
  return result;
}
function copyBytes(directory) {
  const entries = [];
  function visit(current) {
    for (const name of readdirSync(current).sort()) {
      const file = path.join(current, name), info = lstatSync(file);
      assert.equal(info.isSymbolicLink(), false);
      if (info.isDirectory()) visit(file);
      else { assert.equal(info.isFile(), true); assert.equal(info.nlink, 1); entries.push([path.relative(directory, file), readFileSync(file)]); }
    }
  }
  visit(directory); return entries;
}
function moveGeneratedDirectory(root, source, destination) {
  const base = path.resolve(root), from = path.resolve(source), to = path.resolve(destination);
  assert.equal(canonical(base).toLowerCase(), base.toLowerCase());
  for (const value of [from, to]) {
    const relative = path.relative(base, value);
    assert.ok(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  }
  assert.equal(canonical(from).toLowerCase(), from.toLowerCase());
  assert.equal(canonical(path.dirname(to)).toLowerCase(), path.dirname(to).toLowerCase());
  assert.equal(lstatSync(from).isDirectory(), true); assert.equal(lstatSync(from).isSymbolicLink(), false); assert.equal(existsSync(to), false);
  renameSync(from, to);
}
async function forbidModel(app) {
  await app.evaluate(() => {
    globalThis.workspaceWriteUnexpectedCalls = 0;
    globalThis.fetch = async () => { globalThis.workspaceWriteUnexpectedCalls++; throw new Error("WORKSPACE_FOLLOWUP_NETWORK_FORBIDDEN"); };
  });
}
async function installModel(app, fixture) {
  await app.evaluate((_electron, fixture) => {
    const fs = process.getBuiltinModule("fs"), path = process.getBuiltinModule("path"), crypto = process.getBuiltinModule("crypto");
    const requireValue = (value, code) => { if (!value) throw new Error(code); };
    function originalUnchanged() {
      const files = {};
      function walk(directory) {
        for (const name of fs.readdirSync(directory).sort()) {
          const file = path.join(directory, name), info = fs.lstatSync(file);
          requireValue(!info.isSymbolicLink(), "WORKSPACE_ORIGINAL_LINK_APPEARED");
          if (info.isDirectory()) walk(file);
          else files[path.relative(fixture.project, file).replaceAll("\\", "/")] = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
        }
      }
      walk(fixture.project);
      requireValue(JSON.stringify(files) === JSON.stringify(fixture.original), "WORKSPACE_EARLY_ORIGINAL_WRITE");
    }
    globalThis.workspaceWriteEvidence = { requests: 0, originalChecks: 0 };
    // No fallback: only the app's local gateway transport reaches this mock.
    // exec_command and apply_patch are still handled by the fixed real engine.
    globalThis.fetch = async (url, init) => {
      requireValue(url === "https://api.deepseek.com/responses", "WORKSPACE_UNEXPECTED_NETWORK");
      requireValue(init.headers.Authorization === `Bearer ${fixture.key}`, "WORKSPACE_WRONG_SYNTHETIC_KEY");
      originalUnchanged(); globalThis.workspaceWriteEvidence.originalChecks++;
      const body = JSON.parse(init.body), n = ++globalThis.workspaceWriteEvidence.requests;
      requireValue(n <= 4 && body.model === "deepseek-flash" && body.reasoning?.effort === "high" && body.max_output_tokens === 8192, "WORKSPACE_MODEL_CONTRACT");
      const exec = body.tools.find(item => item.name === "exec_command");
      requireValue(exec && JSON.stringify(Object.keys(exec.parameters.properties)) === '["cmd"]', "WORKSPACE_COMMAND_CONTRACT");
      requireValue(body.tools.some(item => item.name === "apply_patch"), "WORKSPACE_PATCH_TOOL_MISSING");
      const current = body.input.slice(body.input.findLastIndex(item => item.role === "user") + 1);
      requireValue(current.filter(item => ["function_call_output", "custom_tool_call_output"].includes(item.type)).length === n - 1, "WORKSPACE_HISTORY_MISMATCH");
      const suffix = crypto.randomUUID(), final = n === 4;
      const item = final ? { id: `workspace-message-${suffix}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "合成 A 子包已修复并验证，四项改动等待显式审阅应用。", annotations: [] }] }
        : n === 2 ? { id: `workspace-item-${suffix}`, type: "custom_tool_call", name: "apply_patch", call_id: `workspace-call-${suffix}`, input: fixture.patch, status: "completed" }
        : { id: `workspace-item-${suffix}`, type: "function_call", name: "exec_command", call_id: `workspace-call-${suffix}`, status: "completed", arguments: JSON.stringify({ cmd: fixture.command }) };
      const response = { id: `workspace-response-${suffix}`, object: "response", model: body.model, status: "completed", output: [item], usage: { input_tokens: 50, output_tokens: 100, total_tokens: 150 } };
      const events = [{ type: "response.created", response: { ...response, output: [], status: "in_progress" } },
        { type: "response.output_item.added", output_index: 0, item: final ? { ...item, content: [], status: "in_progress" } : item },
        ...(final ? [
          { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { ...item.content[0], text: "" } },
          { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text },
          { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: item.content[0].text },
          { type: "response.content_part.done", item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] },
        ] : []), { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response }];
      return new Response(events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    };
  }, fixture);
}

test("desktop explicitly writes only selected A, freezes its scope across selection/restart, and restores it with scoped Undo", { timeout: 480_000 }, async () => {
  const run = createRunDirectory("desktop workspace write 中文"), project = path.join(run.root, "workspace example"), data = path.join(run.root, "desktop");
  const packageA = path.join(project, "packages/a"), held = path.join(run.root, "held original A"), replacement = path.join(run.root, "untouched replacement A");
  const ledger = path.join(run.root, "test-budget.jsonl"), temp = path.join(run.root, "temp");
  const files = {
    "package.json": JSON.stringify({ name: "workspace-write-fixture", private: true, workspaces: ["packages/a", "packages/b"], scripts: { test: "node root-test.mjs" } }),
    "root-test.mjs": "import {writeFileSync} from 'node:fs'; console.log('ROOT_SCRIPT_MUST_NOT_RUN'); writeFileSync('root-script-ran.txt','unexpected'); process.exitCode=91;\n",
    "root.txt": "untouched root bytes\n",
    "packages/a/package.json": JSON.stringify({ name: "@workspace-fixture/a", private: true, type: "module", scripts: { test: "node --test --test-reporter=tap test.mjs" } }),
    "packages/a/index.mjs": beforeSource,
    "packages/a/obsolete.txt": "remove this obsolete A file\n",
    "packages/a/keep.txt": "untouched A bytes\n",
    "packages/a/test.mjs": [
      "import test from 'node:test'; import assert from 'node:assert/strict'; import path from 'node:path'; import {existsSync,readFileSync} from 'node:fs'; import {total} from './index.mjs';",
      "console.log('WORKSPACE_A_CWD',path.basename(path.dirname(process.cwd()))+'/'+path.basename(process.cwd())); console.log('WORKSPACE_NODE_VERSION',process.versions.node);",
      "test('selected npm workspace cwd and readable root/B',()=>{assert.equal(path.basename(process.cwd()),'a'); assert.equal(path.basename(path.dirname(process.cwd())),'packages'); assert.equal(JSON.parse(readFileSync('../../package.json','utf8')).name,'workspace-write-fixture'); assert.equal(JSON.parse(readFileSync('../b/package.json','utf8')).name,'@workspace-fixture/b');});",
      "test('quantity and complete A-only candidate',()=>{assert.equal(total(25,4),100); assert.equal(readFileSync('added-one.mjs','utf8'),\"export const addedOne = 'WORKSPACE_ADDED_ONE';\\n\"); assert.equal(readFileSync('nested/added-two.mjs','utf8'),\"export const addedTwo = 'WORKSPACE_ADDED_TWO';\\n\"); assert.equal(existsSync('obsolete.txt'),false);});",
      "",
    ].join("\n"),
    "packages/b/package.json": JSON.stringify({ name: "@workspace-fixture/b", private: true, type: "module", scripts: { test: "node test.mjs" } }),
    "packages/b/index.mjs": "export const sibling = 'B remains unchanged';\n",
    "packages/b/test.mjs": "import {writeFileSync} from 'node:fs'; console.log('B_SCRIPT_MUST_NOT_RUN'); writeFileSync('b-script-ran.txt','unexpected'); process.exitCode=92;\n",
  };
  mkdirSync(temp);
  for (const [relative, bytes] of Object.entries(files)) { const file = path.join(project, relative); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, bytes); }
  const original = snapshot(project), originalA = snapshot(packageA), originalABytes = copyBytes(packageA), testHash = digest(files["packages/a/test.mjs"]);
  const expected = { ...original, "packages/a/index.mjs": digest(afterSource), "packages/a/added-one.mjs": digest(addedOne), "packages/a/nested/added-two.mjs": digest(addedTwo) };
  delete expected["packages/a/obsolete.txt"];
  const patch = ["*** Begin Patch", "*** Update File: packages/a/index.mjs", "@@", "-" + beforeSource.trimEnd(), "+" + afterSource.trimEnd(),
    "*** Add File: packages/a/added-one.mjs", "+" + addedOne.trimEnd(), "*** Add File: packages/a/nested/added-two.mjs", "+" + addedTwo.trimEnd(),
    "*** Delete File: packages/a/obsolete.txt", "*** End Patch"].join("\n");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(name.toUpperCase())));
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: temp, TMP: temp });
  const launch = () => _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env });
  const originalUnchanged = () => assert.deepEqual(snapshot(project), original);
  let app, passed = false;
  try {
    app = await launch(); let page = await waitForFreshDesktop(app); await forbidModel(app);
    await app.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }); }, project);
    await page.getByRole("button", { name: "选择项目", exact: true }).click();
    await page.getByRole("heading", { name: "一起构建 workspace example", exact: true }).waitFor();
    const initial = (await checked(page, { type: "snapshot" })).state, chatId = initial.activeChatId, projectInfo = initial.projects[0];
    assert.equal(path.resolve(projectInfo.path).toLowerCase(), path.resolve(project).toLowerCase());
    assert.deepEqual([initial.runtime.engine, initial.runtime.shell, initial.runtime.node], [true, true, true]);
    const beforeTaskLedger = readFileSync(ledger);
    await checked(page, { type: "confirm-price", provider: "deepseek" });
    await checked(page, { type: "set-key", provider: "deepseek", key });
    const ordinaryCommand = "Write-Output 'UNSELECTED_VALIDATION_MUST_NOT_RUN'; exit 9";
    await checked(page, { type: "set-test-command", projectId: projectInfo.id, command: ordinaryCommand, expectedRevision: projectInfo.settingsRevision });
    async function saveVisibleSelection(relative) {
      await page.getByRole("button", { name: "设置", exact: true }).click();
      await page.getByRole("button", { name: "检查项目", exact: true }).click();
      await page.getByRole("button", { name: "识别工作区子包", exact: true }).click();
      await page.getByRole("radio", { name: `选择子包 ${relative}`, exact: true }).check();
      await page.getByRole("button", { name: "保存子包选择", exact: true }).click();
      await page.getByRole("region", { name: "已保存子包选择", exact: true }).getByText(relative, { exact: true }).waitFor();
      const state = (await checked(page, { type: "snapshot" })).state;
      assert.equal(state.workspaceSelection.projectId, projectInfo.id); assert.equal(state.workspaceSelection.selection.current.relative, relative);
      await page.getByRole("button", { name: "关闭设置", exact: true }).click();
      return state.workspaceSelection.selection;
    }
    const savedA = await saveVisibleSelection("packages/a");
    await page.getByRole("combobox", { name: "任务方式" }).selectOption("write");
    const selected = page.getByRole("group", { name: "当前所选子包", exact: true });
    await selected.getByText("packages/a", { exact: true }).waitFor();
    assert.match(await selected.innerText(), /@workspace-fixture\/a/);
    assert.equal(await app.evaluate(() => globalThis.workspaceWriteUnexpectedCalls), 0); assert.deepEqual(readFileSync(ledger), beforeTaskLedger); originalUnchanged();
    await installModel(app, { project, original, patch, command, key });
    await page.getByRole("textbox", { name: "输入任务" }).fill("只修复 A 子包的数量计算，添加两个合成模块并删除 obsolete.txt；先运行所选子包测试，再在隔离副本修改并复验，等待审阅。");
    await page.getByRole("button", { name: "在所选子包中发送", exact: true }).click();
    const chat = await finished(page, chatId);
    assert.equal(chat.execution, "ended", chat.error ?? "workspace task unfinished");
    assert.ok(chat.stats.plan?.messageId,"A scoped task keeps the plan in the verified task record");
    assert.equal(chat.baselineExit, 1); assert.equal(chat.verification, "passed"); assert.equal(chat.verificationCommand, command);
    assert.deepEqual(chat.changes.map(item => [item.relative, item.status]), changes.map(relative => [relative, "pending"]));
    const commands = chat.tools.filter(item => item.exitCode !== null);
    assert.deepEqual(commands.map(item => item.exitCode), [1, 0]);
    for (const item of commands) { assert.match(item.output, /WORKSPACE_A_CWD packages\/a/); assert.match(item.output, /WORKSPACE_NODE_VERSION 24\.8\.0/); }
    assert.match(commands[0].output, /^# fail 1$/m); assert.match(commands[0].output, /quantity and complete A-only candidate/);
    assert.match(commands[1].output, /^# pass 2$/m); assert.match(commands[1].output, /^# fail 0$/m);
    assert.doesNotMatch(chat.tools.map(item => item.output).join("\n"), /ROOT_SCRIPT_MUST_NOT_RUN|B_SCRIPT_MUST_NOT_RUN|UNSELECTED_VALIDATION_MUST_NOT_RUN/);
    assert.deepEqual(await app.evaluate(() => globalThis.workspaceWriteEvidence), { requests: 4, originalChecks: 4 }); originalUnchanged();
    const record = JSON.parse(readFileSync(path.join(data, "tasks", chatId, "task.json"), "utf8"));
    assert.equal(path.dirname(record.taskDirectory), path.join(data, "reviews"));
    const privateDir = path.join(record.taskDirectory, "private"), workspace = path.join(record.taskDirectory, "workspace");
    const baseline = JSON.parse(readFileSync(path.join(privateDir, "baseline.json"), "utf8")), frozen = JSON.parse(readFileSync(path.join(privateDir, "frozen.json"), "utf8"));
    assert.equal(baseline.version, 3); assert.equal(baseline.writeScope.relative, "packages/a"); assert.match(baseline.writeScope.identity, /^[a-f0-9]{40}$/);
    assert.deepEqual(captureHashes(baseline), original); assert.deepEqual(captureHashes(frozen), expected);
    assert.deepEqual(snapshot(workspace), { ...expected, [`.lcodex-root-${path.basename(record.taskDirectory)}`]: digest(path.basename(record.taskDirectory) + "\n") });
    assert.equal(digest(readFileSync(path.join(workspace, "packages/a/test.mjs"))), testHash);
    const outcome = JSON.parse(readFileSync(path.join(record.runRoot, "outcome.json"), "utf8"));
    assert.equal(outcome.status, "completed"); assert.equal(outcome.requests, 4); assert.equal(outcome.processesEnded, true);
    const config = readOutcomeTaskConfig(record.runRoot, outcome);
    assert.ok(config);
    assert.equal(config.snapshot.version, 3); assert.deepEqual(config.snapshot.workspaceChoice.scope, baseline.writeScope);
    assert.equal(config.snapshot.workspaceChoice.rootIdentity, baseline.rootIdentity);
    assert.equal(config.snapshot.verification.command, ordinaryCommand);
    assert.deepEqual(config.snapshot.workspaceExecution, { selectionRevision: savedA.revision, command });
    const immutable = Object.fromEntries(["baseline.json", "frozen.json", "review.json"].map(name => [name, digest(readFileSync(path.join(privateDir, name)))]));
    function assertFrozen() {
      for (const [name, hash] of Object.entries(immutable)) assert.equal(digest(readFileSync(path.join(privateDir, name))), hash);
      assert.equal(readFileSync(path.join(record.runRoot, "task-config.json"), "utf8"), config.bytes);
    }
    const ledgerAfterTask = readFileSync(ledger), toolsBefore = chat.tools;
    await forbidModel(app);
    // Registering a nested project is read-only. Its ordinary write must not
    // bypass the parent review lock, create a task, or call the model.
    await app.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }); }, packageA);
    const nestedState = (await checked(page, { type: "choose-project" })).state, nestedChatId = nestedState.activeChatId;
    const nestedProject = nestedState.projects.find(item => item.id === nestedState.chats.find(chat => chat.id === nestedChatId).projectId);
    assert.equal(path.resolve(nestedProject.path).toLowerCase(), path.resolve(packageA).toLowerCase());
    await checked(page, { type: "set-mode", chatId: nestedChatId, mode: "write" });
    assert.deepEqual(await request(page, { type: "send", chatId: nestedChatId, text: "不应越过父项目待审阅锁。" }), { ok: false, code: "PROJECT_LOCK_BUSY_RECONCILE_REQUIRED" });
    const refused = (await checked(page, { type: "snapshot" })).state.chats.find(item => item.id === nestedChatId);
    assert.equal(refused.execution, "idle"); assert.deepEqual(refused.messages, []); assert.deepEqual(refused.tools, []);
    assert.equal(existsSync(path.join(data, "tasks", nestedChatId)), false);
    await checked(page, { type: "select-chat", chatId });
    const savedB = await saveVisibleSelection("packages/b"); assert.notEqual(savedB.revision, savedA.revision);
    await selected.getByText("packages/b", { exact: true }).waitFor();
    originalUnchanged(); assertFrozen(); assert.deepEqual(readFileSync(ledger), ledgerAfterTask); assert.equal(await app.evaluate(() => globalThis.workspaceWriteUnexpectedCalls), 0);
    await app.close(); app = undefined;
    const handoffFile = path.join(privateDir, "suspended.json"), journalFile = path.join(privateDir, "apply.jsonl");
    const handoff = readFileSync(handoffFile), journal = readFileSync(journalFile), lockFile = path.join(data, "reviews", `${baseline.projectId}.lock`);
    assert.equal(existsSync(lockFile), false);
    moveGeneratedDirectory(run.root, packageA, held); mkdirSync(packageA);
    for (const [relative, bytes] of originalABytes) { const file = path.join(packageA, relative); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, bytes, { flag: "wx" }); }
    originalUnchanged(); assert.deepEqual(snapshot(held), originalA);
    app = await launch(); await forbidModel(app); page = await app.firstWindow();
    await page.getByRole("button", { name: "核对并重开审阅", exact: true }).waitFor();
    const cold = (await checked(page, { type: "snapshot" })).state;
    assert.deepEqual(cold.workspaceSelection, { projectId: projectInfo.id, selection: savedB });
    await page.getByRole("group", { name: "当前所选子包", exact: true }).getByText("packages/b", { exact: true }).waitFor();
    assert.deepEqual(await request(page, { type: "reopen-review", chatId }), { ok: false, code: "REVIEW_SCOPE_CHANGED" });
    assert.deepEqual(readFileSync(handoffFile), handoff); assert.deepEqual(readFileSync(journalFile), journal); assert.equal(existsSync(lockFile), false);
    assertFrozen(); originalUnchanged(); assert.deepEqual(snapshot(held), originalA); assert.deepEqual(readFileSync(ledger), ledgerAfterTask);
    assert.equal(await app.evaluate(() => globalThis.workspaceWriteUnexpectedCalls), 0);
    moveGeneratedDirectory(run.root, packageA, replacement); moveGeneratedDirectory(run.root, held, packageA);
    assert.deepEqual(snapshot(replacement), originalA);
    await page.getByRole("button", { name: "核对并重开审阅", exact: true }).click();
    await page.getByText("4 个待应用文件", { exact: true }).waitFor();
    const reopenedState = (await checked(page, { type: "snapshot" })).state, reopened = reopenedState.chats.find(item => item.id === chatId);
    assert.equal(reopened.execution, "ended"); assert.equal(reopened.reviewId, chat.reviewId); assert.deepEqual(reopened.tools, toolsBefore);
    assert.deepEqual(reopened.changes, chat.changes); assert.deepEqual(reopenedState.workspaceSelection.selection, savedB);
    assert.equal(existsSync(handoffFile), false); assertFrozen(); originalUnchanged();
    await page.getByRole("button", { name: "应用全部", exact: true }).click();
    await until(() => checked(page, { type: "snapshot" }), reply => reply.state.chats.find(item => item.id === chatId)?.changes.every(item => item.status === "applied"), 30_000, "WORKSPACE_APPLY_DID_NOT_FINISH");
    assert.deepEqual(snapshot(project), expected); assert.deepEqual(snapshot(replacement), originalA); assert.equal(existsSync(lockFile), false); assertFrozen();
    const undoFile = path.join(data, "project-undo", digest(canonical(project).toLowerCase()), "state.json"), undoBytes = readFileSync(undoFile);
    const undoRecord = JSON.parse(undoBytes);
    assert.equal(undoRecord.version, 2); assert.equal(undoRecord.pending, null); assert.deepEqual(undoRecord.receipt.writeScope, baseline.writeScope);
    assert.deepEqual(undoRecord.receipt.files.map(item => item.relative).sort(), changes);
    assert.deepEqual(readFileSync(ledger), ledgerAfterTask); assert.equal(await app.evaluate(() => globalThis.workspaceWriteUnexpectedCalls), 0);
    await app.close(); app = undefined;
    app = await launch(); await forbidModel(app); page = await app.firstWindow();
    await page.getByRole("button", { name: "设置", exact: true }).waitFor();
    assert.deepEqual(readFileSync(undoFile), undoBytes); assert.deepEqual(snapshot(project), expected);
    await checked(page, { type: "delete-key", provider: "deepseek" });
    await checked(page, { type: "delete-chat", chatId });
    assert.equal(existsSync(path.join(data, "tasks", chatId)), false); assert.deepEqual(readFileSync(undoFile), undoBytes);
    await page.getByRole("button", { name: "在 workspace example 中新建聊天", exact: true }).click();
    await page.getByRole("heading", { name: "一起构建 workspace example", exact: true }).waitFor();
    const ready = (await checked(page, { type: "preview-project-undo", projectId: projectInfo.id })).undoPreview;
    assert.equal(ready.status, "ready"); assert.equal(ready.files.length, 4); assert.ok(ready.files.every(item => item.status === "ready"));
    assert.deepEqual(ready.files.map(item => [item.relative, item.action]).sort(), [
      [changes[0], "remove-created"], [changes[1], "restore-modified"], [changes[2], "remove-created"], [changes[3], "recreate-deleted"],
    ]);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "撤回最近一次应用", exact: true }).click();
    const undo = page.getByRole("dialog", { name: "撤回最近一次应用", exact: true });
    for (const relative of changes) await undo.getByText(relative, { exact: true }).waitFor();
    await undo.getByRole("button", { name: "撤回最近一次应用", exact: true }).click();
    assert.deepEqual(snapshot(project), expected); assert.deepEqual(readFileSync(undoFile), undoBytes);
    await undo.getByRole("button", { name: "确认撤回", exact: true }).click();
    await undo.getByText("已撤回全部 4 个文件。", { exact: true }).waitFor();
    const restored = (await checked(page, { type: "preview-project-undo", projectId: projectInfo.id })).undoPreview;
    assert.equal(restored.status, "finished"); assert.ok(restored.files.every(item => item.status === "restored"));
    originalUnchanged(); assert.deepEqual(snapshot(replacement), originalA); assert.equal(existsSync(lockFile), false);
    assert.equal(digest(readFileSync(path.join(packageA, "test.mjs"))), testHash);
    const afterUndo = JSON.parse(readFileSync(undoFile, "utf8")); assert.deepEqual(afterUndo.receipt.writeScope, baseline.writeScope); assert.equal(afterUndo.pending, null);
    assert.deepEqual(readFileSync(ledger), ledgerAfterTask); assert.equal(await app.evaluate(() => globalThis.workspaceWriteUnexpectedCalls), 0);
    await app.close(); app = undefined;
    console.log(JSON.stringify({ desktopWorkspaceWrite: { mockRequests: 4, actualNpmExits: [1, 0], scope: "packages/a", changes: 4,
      nestedWriteRefused: true, changedSelection: "packages/b", wrongEntityRejected: true, coldReview: true, sourceChatDeleted: true, scopedUndo: true, followupHttp: 0, realApi: false } }));
    passed = true;
  } finally {
    await stopAndCloseDesktop(app);
    if (passed) run.cleanup(); else console.log("Retained desktop workspace write fixture:", path.basename(run.root));
  }
});
