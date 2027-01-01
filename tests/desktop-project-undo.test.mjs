import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";

const key = "sk-synthetic-desktop-undo-only-not-a-real-key";
const original = "export function total(items) { return items.reduce((sum, item) => sum + item.unitCents, 0); }\n";
const verification = "& 'C:/nvm4w/nodejs/node.exe' --preserve-symlinks --preserve-symlinks-main --test; exit $LASTEXITCODE";
const request = (page, value) => page.evaluate(command => window.lcodex.request(command), value);

async function checked(page, value) {
  const reply = await request(page, value);
  assert.equal(reply.ok, true, reply.code);
  return reply;
}

async function until(read, done, timeout, code) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (done(value)) return value;
    await delay(75);
  }
  throw new Error(code);
}

test("desktop confirms a real guarded undo after restart and source chat deletion", { timeout: 240_000 }, async () => {
  const run = createRunDirectory("desktop project undo 中文"), project = path.join(run.root, "undo example"), temp = path.join(run.root, "temp");
  const file = path.join(project, "catalog.mjs"), note = path.join(project, ".env"), ledger = path.join(run.root, "test-budget.jsonl");
  mkdirSync(project); mkdirSync(temp); mkdirSync(path.join(project, "test"));
  writeFileSync(file, original); writeFileSync(note, "SYNTHETIC_PRIVATE_UNDO\n");
  writeFileSync(path.join(project, "package.json"), '{"name":"desktop-undo","type":"module","private":true}');
  writeFileSync(path.join(project, "test/catalog.test.mjs"), "import test from 'node:test'; import assert from 'node:assert/strict'; import {total} from '../catalog.mjs'; test('quantity',()=>assert.equal(total([{unitCents:25,quantity:4}]),100));\n");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(name.toUpperCase())));
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: temp, TMP: temp });
  const launch = () => _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env });
  let app, clean = false;
  try {
    app = await launch();
    let page = await waitForFreshDesktop(app, { manualReview: true });
    await app.evaluate((_electron, mock) => { (0, eval)(mock); }, readFileSync(path.resolve("tests/mock-model.mjs"), "utf8"));
    await app.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }); }, project);
    await page.getByRole("button", { name: "选择项目", exact: true }).click();
    await page.getByRole("heading", { name: "一起构建 undo example" }).waitFor();
    const state = (await checked(page, { type: "snapshot" })).state, chatId = state.activeChatId, item = state.projects[0];
    await checked(page, { type: "confirm-price", provider: "deepseek" });
    await checked(page, { type: "set-key", provider: "deepseek", key });
    await checked(page, { type: "set-test-command", projectId: item.id, command: verification, expectedRevision: item.settingsRevision });
    await checked(page, { type: "set-mode", chatId, mode: "write" });
    await checked(page, { type: "send", chatId, text: "修复合成总价函数并验证，原件等待审阅。" });
    const finishedState = await until(() => checked(page, { type: "snapshot" }), response => !response.state.busy &&
      ["ended", "failed", "stopped", "reconcile"].includes(response.state.chats.find(chat => chat.id === chatId)?.execution), 90_000, "DESKTOP_UNDO_TASK_TIMEOUT");
    const finished = finishedState.state.chats.find(chat => chat.id === chatId);
    assert.equal(finished.execution, "ended", finished.error ?? "task unfinished");
    assert.deepEqual(finished.changes.map(change => change.relative), ["catalog.mjs"]);
    assert.equal(readFileSync(file, "utf8"), original);
    const beforeApply = (await checked(page, { type: "preview-project-undo", projectId: item.id })).undoPreview;
    assert.equal(beforeApply.status, "needs-reconcile");
    await checked(page, { type: "apply", chatId, reviewId: finished.reviewId, files: ["catalog.mjs"] });
    assert.match(readFileSync(file, "utf8"), /item\.unitCents \* item\.quantity/);
    const ledgerAfterApp = readFileSync(ledger);
    await app.close(); app = undefined;

    app = await launch(); page = await app.firstWindow();
    await page.getByRole("button", { name: "设置", exact: true }).waitFor();
    await app.evaluate(() => { globalThis.undoNetworkCalls = 0; globalThis.fetch = async () => { globalThis.undoNetworkCalls++; throw new Error("SYNTHETIC_UNDO_NETWORK_FORBIDDEN"); }; });
    await checked(page, { type: "delete-key", provider: "deepseek" });
    await checked(page, { type: "delete-chat", chatId });
    assert.equal(existsSync(path.join(run.root, "desktop/tasks", chatId)), false);
    await page.getByRole("button", { name: "在 undo example 中新建聊天", exact: true }).click();
    await page.getByRole("heading", { name: "一起构建 undo example", exact: true }).waitFor();
    const ready = (await checked(page, { type: "preview-project-undo", projectId: item.id })).undoPreview;
    assert.equal(ready.status, "ready");
    assert.deepEqual(ready.files, [{ relative: "catalog.mjs", action: "restore-modified", status: "ready" }]);
    assert.deepEqual(await request(page, { type: "restore-project-undo", projectId: item.id, expectedRevision: "1".repeat(64) }), { ok: false, code: "PROJECT_UNDO_CHANGED" });
    const appliedBytes = readFileSync(file);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "撤回最近一次应用", exact: true }).click();
    const undo = page.getByRole("dialog", { name: "撤回最近一次应用", exact: true });
    await undo.getByText("catalog.mjs", { exact: true }).waitFor();
    await undo.getByRole("button", { name: "撤回最近一次应用", exact: true }).click();
    assert.deepEqual(readFileSync(file), appliedBytes, "Preview and opening the confirmation do not modify the project");
    await undo.getByRole("button", { name: "确认撤回", exact: true }).click();
    await until(() => request(page, { type: "preview-project-undo", projectId: item.id }), response =>
      response.ok && response.undoPreview.status === "finished", 30_000, "DESKTOP_UNDO_CONFIRMATION_TIMEOUT");
    assert.equal(readFileSync(file, "utf8"), original);
    assert.equal(readFileSync(note, "utf8"), "SYNTHETIC_PRIVATE_UNDO\n");
    assert.deepEqual(readFileSync(ledger), ledgerAfterApp);
    assert.equal(await app.evaluate(() => globalThis.undoNetworkCalls), 0);
    const restored = (await checked(page, { type: "preview-project-undo", projectId: item.id })).undoPreview;
    assert.deepEqual(restored.files, [{ relative: "catalog.mjs", action: "restore-modified", status: "restored" }]);
    await app.close(); app = undefined; clean = true;
  } finally {
    await stopAndCloseDesktop(app);
    if (clean) run.cleanup(); else console.log("Retained desktop project undo fixture:", path.basename(run.root));
  }
});
