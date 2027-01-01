import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";

const input = "// old label\n// untouched separator\nexport function total(items) { return items.reduce((sum, item) => sum + item.unitCents, 0); }\n";
const partial = input.replace("old label", "new label");
const verification = "& 'C:/nvm4w/nodejs/node.exe' --preserve-symlinks --preserve-symlinks-main --test; exit $LASTEXITCODE";
const key = "sk-synthetic-desktop-review-hunks-not-a-real-key";
const request = (page, command) => page.evaluate(command => window.lcodex.request(command), command);

async function checked(page, command) {
  const reply = await request(page, command);
  assert.equal(reply.ok, true, reply.code);
  return reply;
}

async function stoppedState(page, chatId) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const { state } = await checked(page, { type: "snapshot" });
    const chat = state.chats.find(chat => chat.id === chatId);
    if (!state.busy && ["ended", "failed", "stopped", "reconcile"].includes(chat?.execution)) return chat;
    await delay(75);
  }
  throw new Error("DESKTOP_HUNK_TASK_TIMEOUT");
}

test("desktop confirms one change block, preserves the rest and retires verification of the complete proposal", { timeout: 240_000 }, async () => {
  const run = createRunDirectory("desktop review hunks 中文"), project = path.join(run.root, "hunks example"), temp = path.join(run.root, "temp");
  const source = path.join(project, "catalog.mjs"), ledger = path.join(run.root, "test-budget.jsonl");
  mkdirSync(project); mkdirSync(temp); mkdirSync(path.join(project, "test"));
  writeFileSync(source, input);
  writeFileSync(path.join(project, "package.json"), '{"name":"desktop-hunks","type":"module","private":true}');
  writeFileSync(path.join(project, "test/catalog.test.mjs"), "import test from 'node:test'; import assert from 'node:assert/strict'; import {total} from '../catalog.mjs'; test('quantity',()=>assert.equal(total([{unitCents:25,quantity:4}]),100));\n");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(name.toUpperCase())));
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: temp, TMP: temp });
  const launch = () => _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env });
  let app, passed = false;
  try {
    const oldMock = readFileSync(path.resolve("tests/mock-model.mjs"), "utf8"), patch = String.raw`@@\n-export function total`;
    assert.ok(oldMock.includes(patch));
    const mock = oldMock.replace(patch, String.raw`@@\n-// old label\n+// new label\n@@\n-export function total`);
    app = await launch(); let page = await waitForFreshDesktop(app, { manualReview: true });
    await app.evaluate((_electron, fixture) => { (0, eval)(fixture); }, mock);
    await app.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }); }, project);
    await page.getByRole("button", { name: "选择项目", exact: true }).click();
    await page.getByRole("heading", { name: "一起构建 hunks example", exact: true }).waitFor();
    const { state } = await checked(page, { type: "snapshot" }), chatId = state.activeChatId, item = state.projects[0];
    await checked(page, { type: "confirm-price", provider: "deepseek" });
    await checked(page, { type: "set-key", provider: "deepseek", key });
    await checked(page, { type: "set-test-command", projectId: item.id, command: verification, expectedRevision: item.settingsRevision });
    await checked(page, { type: "set-mode", chatId, mode: "write" });
    await checked(page, { type: "send", chatId, text: "修复合成总价并更新标签，实际改动等待选择审阅。" });
    const task = await stoppedState(page, chatId);
    assert.equal(task.execution, "ended", task.error ?? "task unfinished"); assert.equal(task.verification, "passed");
    assert.equal(readFileSync(source, "utf8"), input);
    const ledgerAfterTask = readFileSync(ledger);
    await app.evaluate(() => { globalThis.hunkNetworkCalls = 0; globalThis.fetch = async () => { globalThis.hunkNetworkCalls++; throw new Error("SYNTHETIC_HUNK_NETWORK_FORBIDDEN"); }; });
    const oldPlan = (await checked(page, { type: "preview-review-hunks", chatId, reviewId: task.reviewId, relative: "catalog.mjs" })).hunkPlan;
    assert.equal(oldPlan.hunks.length, 2);
    await page.getByRole("button", { name: /^改动/ }).click();
    await page.getByRole("button", { name: "选择改动块", exact: true }).click();
    const first = page.getByRole("checkbox", { name: "选择改动块 1", exact: true }), second = page.getByRole("checkbox", { name: "选择改动块 2", exact: true });
    await first.waitFor(); assert.equal(await first.isChecked(), false); assert.equal(await second.isChecked(), false);
    assert.equal(await page.getByRole("button", { name: "应用全部", exact: true }).isDisabled(), true);
    await first.check();
    await page.getByRole("button", { name: "应用所选改动块", exact: true }).click();
    assert.equal(readFileSync(source, "utf8"), input);
    await page.getByRole("button", { name: "确认应用所选改动块", exact: true }).click();
    await page.getByText("部分已应用", { exact: true }).waitFor();
    assert.equal(readFileSync(source, "utf8"), partial);
    const applied = (await checked(page, { type: "snapshot" })).state.chats.find(chat => chat.id === chatId);
    assert.deepEqual(applied.changes[0].appliedHunks, { selected: 1, total: 2 }); assert.equal(applied.verification, "unverified");
    assert.equal(applied.tools.length, task.tools.length);
    await page.getByRole("button", { name: "返回整文件视图", exact: true }).click();
    await page.getByText("原始提案（含未应用改动）", { exact: true }).waitFor();
    assert.deepEqual(readFileSync(ledger), ledgerAfterTask); assert.equal(await app.evaluate(() => globalThis.hunkNetworkCalls), 0);
    await app.close(); app = undefined;
    app = await launch(); page = await app.firstWindow();
    await page.getByRole("button", { name: "设置", exact: true }).waitFor();
    const reopened = (await checked(page, { type: "snapshot" })).state.chats.find(chat => chat.id === chatId);
    assert.deepEqual(reopened.changes[0].appliedHunks, { selected: 1, total: 2 }); assert.equal(reopened.verification, "unverified");
    assert.deepEqual(await request(page, { type: "apply-review-hunks", chatId, reviewId: task.reviewId, relative: "catalog.mjs", planId: oldPlan.planId, hunks: [oldPlan.hunks[1].id] }), { ok: false, code: "REVIEW_UNAVAILABLE" });
    assert.equal(readFileSync(source, "utf8"), partial); assert.deepEqual(readFileSync(ledger), ledgerAfterTask);
    await app.close(); app = undefined; passed = true;
  } finally {
    await stopAndCloseDesktop(app);
    if (passed) run.cleanup(); else console.log("Retained desktop hunk fixture:", path.basename(run.root));
  }
});
