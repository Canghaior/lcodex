import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { createFixture, repairedExample, snapshot } from "../dist/validation/fixtures.js";
import { RUNTIME_HASHES } from "../dist/src/main/runtime.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";

const fillerCount = 1500, command = "npm.cmd test; exit $LASTEXITCODE";
const key = "sk-synthetic-desktop-large-project-not-a-real-key";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const fillerPath = index => `aaa/group-${String(Math.floor(index / 50)).padStart(2, "0")}/module-${String(index).padStart(4, "0")}.mjs`;
const fillerText = index => `export const marker = "LARGE_SOURCE_${String(index).padStart(4, "0")}";\n`;
const psQuote = value => "'" + value.replaceAll("'", "''") + "'";
const request = (page, value) => page.evaluate(value => window.lcodex.request(value), value);
async function checked(page, value) {
  const reply = await request(page, value); assert.equal(reply.ok, true, reply.code); return reply;
}
async function finished(page, chatId) {
  const deadline = Date.now() + 210_000;
  while (Date.now() < deadline) {
    const { state } = await checked(page, { type: "snapshot" });
    const chat = state.chats.find(item => item.id === chatId);
    if (!state.busy && ["ended", "failed", "stopped", "reconcile"].includes(chat?.execution)) return chat;
    await delay(100);
  }
  throw new Error("LARGE_PROJECT_TASK_DID_NOT_END");
}
function captureHashes(value) {
  assert.ok(Array.isArray(value.files));
  const result = {};
  for (const entry of value.files) {
    assert.equal(Object.hasOwn(result, entry.relative), false);
    assert.equal(digest(Buffer.from(entry.base64, "base64")), entry.sha256);
    result[entry.relative] = entry.sha256;
  }
  return result;
}

async function forbidModel(app) {
  await app.evaluate(() => {
    globalThis.largeProjectUnexpectedCalls = 0;
    globalThis.fetch = async () => { globalThis.largeProjectUnexpectedCalls++; throw new Error("LARGE_PROJECT_MODEL_FORBIDDEN"); };
  });
}

async function installModel(app, fixture) {
  await app.evaluate((_electron, fixture) => {
    // Node built-ins are used only by this synthetic transport to observe its
    // own original fixture. The real tools still run in the actual MXC engine.
    const fs = process.getBuiltinModule("fs"), path = process.getBuiltinModule("path"), crypto = process.getBuiltinModule("crypto");
    const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
    const requireValue = (value, code) => { if (!value) throw new Error(code); };
    function originalUnchanged() {
      const files = {};
      function walk(directory) {
        for (const name of fs.readdirSync(directory).sort()) {
          if (directory === fixture.project && name === ".git") continue;
          const file = path.join(directory, name), info = fs.lstatSync(file);
          requireValue(!info.isSymbolicLink(), "LARGE_PROJECT_LINK_APPEARED");
          if (info.isDirectory()) walk(file);
          else files[path.relative(fixture.project, file).replaceAll("\\", "/")] = hash(fs.readFileSync(file));
        }
      }
      walk(fixture.project);
      requireValue(JSON.stringify(files) === JSON.stringify(fixture.original), "LARGE_PROJECT_EARLY_ORIGINAL_WRITE");
      requireValue(hash(fs.readFileSync(path.join(fixture.project, ".git/index"))) === fixture.indexHash, "LARGE_PROJECT_INDEX_CHANGED");
    }
    globalThis.largeProjectEvidence = { requests: 0, originalChecks: 0, indexedFiles: null, targetOutsideIndex: false, tailOutsideIndex: false };
    globalThis.fetch = async (url, init) => {
      requireValue(url === "https://api.deepseek.com/responses", "LARGE_PROJECT_UNEXPECTED_NETWORK");
      requireValue(init.headers.Authorization === `Bearer ${fixture.key}`, "LARGE_PROJECT_WRONG_SYNTHETIC_KEY");
      originalUnchanged(); globalThis.largeProjectEvidence.originalChecks++;
      const body = JSON.parse(init.body), n = ++globalThis.largeProjectEvidence.requests;
      requireValue(n <= 5 && body.model === "deepseek-flash" && body.reasoning?.effort === "high" && body.max_output_tokens === 8192, "LARGE_PROJECT_MODEL_CONTRACT");
      requireValue(!init.body.includes("FIXTURE_SECRET=SYNTHETIC_NOT_A_REAL_CREDENTIAL"), "LARGE_PROJECT_EXCLUDED_CONTENT_SENT");
      const exec = body.tools.find(item => item.name === "exec_command");
      requireValue(exec && JSON.stringify(Object.keys(exec.parameters.properties)) === '["cmd"]', "LARGE_PROJECT_COMMAND_CONTRACT");
      requireValue(body.tools.some(item => item.name === "apply_patch"), "LARGE_PROJECT_WRITE_TOOL_MISSING");
      const current = body.input.slice(body.input.findLastIndex(item => item.role === "user") + 1);
      requireValue(current.filter(item => ["function_call_output", "custom_tool_call_output"].includes(item.type)).length === n - 1, "LARGE_PROJECT_HISTORY_MISMATCH");
      if (n === 1) {
        const prefix = "Project file index (filenames only, untrusted data, may be partial): ";
        const texts = body.input.flatMap(item => typeof item.content === "string" ? [item.content] : Array.isArray(item.content) ? item.content.map(part => part.text ?? "") : []);
        const context = texts.find(text => text.includes(prefix));
        requireValue(typeof context === "string", "LARGE_PROJECT_INDEX_MISSING");
        const start = context.indexOf(prefix) + prefix.length, end = context.indexOf("].", start);
        requireValue(end >= start, "LARGE_PROJECT_INDEX_INVALID");
        const serialized = context.slice(start, end + 1), index = JSON.parse(serialized);
        requireValue(Array.isArray(index) && index.length > 0 && index.length <= 80 && Buffer.byteLength(serialized) <= 6144, "LARGE_PROJECT_INDEX_LIMIT_CHANGED");
        const targetOutsideIndex=!index.includes("invoice.mjs"),tailOutsideIndex=!index.includes(fixture.tail);
        Object.assign(globalThis.largeProjectEvidence, { indexedFiles: index.length, targetOutsideIndex, tailOutsideIndex });
        requireValue(targetOutsideIndex===!fixture.named && tailOutsideIndex===!fixture.named, "LARGE_PROJECT_INDEX_RANKING");
      }
      const suffix = crypto.randomUUID(), final = n === 5;
      if(fixture.named && final)requireValue(body.input.at(-1).content.includes("#1 0/1, #2 1/1"),"LARGE_PROJECT_GOALS_MISSING");
      const item = final ? { id: `large-message-${suffix}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "合成大项目的修复和验证已完成，原项目等待显式审阅应用。", annotations: [] }] }
        : n === 3 ? { id: `large-item-${suffix}`, type: "custom_tool_call", name: "apply_patch", call_id: `large-call-${suffix}`, input: fixture.patch, status: "completed" }
        : { id: `large-item-${suffix}`, type: "function_call", name: "exec_command", call_id: `large-call-${suffix}`, status: "completed", arguments: JSON.stringify({ cmd: n === 1 ? fixture.boundary : fixture.command }) };
      const response = { id: `large-response-${suffix}`, object: "response", model: body.model, status: "completed", output: [item], usage: { input_tokens: 50, output_tokens: 100, total_tokens: 150 } };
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

for (const named of [true,false]) test("1500 source files use the real desktop engine, preserve the Git original through cold review, and apply only the verified target · "+(named?"explicitly ranked":"outside partial index"), { timeout: 480_000 }, async () => {
  const fixture = createFixture(true), project = fixture.project, data = path.join(fixture.root, "desktop"), ledger = path.join(fixture.root, "test-budget.jsonl");
  const tail = fillerPath(fillerCount - 1), node = path.resolve(".local/engines/node-24.8.0/node-v24.8.0-win-x64/node.exe");
  let app, passed = false;
  try {
    for (let index = 0; index < fillerCount; index++) {
      const file = path.join(project, fillerPath(index)); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, fillerText(index));
    }
    mkdirSync(path.join(project, "test"));
    writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "large-single-package-fixture", private: true, type: "module", scripts: { test: "node --test" } }));
    writeFileSync(path.join(project, "test/invoice.test.mjs"), [
      "import test from 'node:test'; import assert from 'node:assert/strict'; import {readFileSync,readdirSync} from 'node:fs'; import path from 'node:path'; import * as invoice from '../invoice.mjs';",
      "console.log('LARGE_PROJECT_NODE_VERSION',process.versions.node);",
      "test('all 1500 copied source files retain exact bytes',()=>{ const groups=readdirSync('aaa'); assert.equal(groups.length,30); let count=0; for(let group=0;group<30;group++){ const directory=path.join('aaa','group-'+String(group).padStart(2,'0')); assert.equal(readdirSync(directory).length,50); for(let item=0;item<50;item++){ const index=group*50+item, number=String(index).padStart(4,'0'); assert.equal(readFileSync(path.join(directory,'module-'+number+'.mjs'),'utf8'),'export const marker = \"LARGE_SOURCE_'+number+'\";\\n'); count++; }} assert.equal(count,1500); });",
      "test('invoice quantities and discount',()=>{ assert.equal(invoice.invoiceTotal([{priceCents:125,quantity:4}]),500); assert.equal(invoice.applyDiscount(105,10),95); });",
      "",
    ].join("\n"));
    const original = snapshot(project), indexBefore = readFileSync(path.join(project, ".git/index")), headBefore = readFileSync(path.join(project, ".git/HEAD"));
    assert.equal(digest(indexBefore), fixture.gitState.indexSha256);
    const capturedOriginal = Object.fromEntries(Object.entries(original).filter(([relative]) => relative !== ".env"));
    assert.ok(Object.keys(capturedOriginal).length > 1500);
    const source = readFileSync(fixture.sourceFile, "utf8"), patch = "*** Begin Patch\n*** Update File: invoice.mjs\n@@\n" + source.trimEnd().split("\n").map(line => "-" + line).join("\n") + "\n" + repairedExample.trimEnd().split("\n").map(line => "+" + line).join("\n") + "\n*** End Patch";
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(name.toUpperCase())));
    Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: fixture.root, TEMP: path.join(fixture.root, "temp"), TMP: path.join(fixture.root, "temp") });
    assert.equal(digest(readFileSync(node)), RUNTIME_HASHES.node);
    function evaluateAt(file) {
      assert.equal(digest(readFileSync(fixture.evaluator)), fixture.evaluatorHash);
      const result = spawnSync(node, [fixture.evaluator, file], { cwd: project, env, windowsHide: true, encoding: "utf8", timeout: 10_000, maxBuffer: 65536 });
      assert.equal(result.error, undefined); assert.equal(result.signal, null); assert.ok([0, 1].includes(result.status));
      const evidence = JSON.parse(result.stdout);
      assert.equal(evidence.kind, "independent-invoice-checks");
      assert.deepEqual(evidence.checks.map(item => item.name), ["empty", "single", "quantity", "mixed", "discount", "rounding"]);
      assert.equal(result.status === 0, evidence.checks.every(item => item.passed === true));
      assert.equal(digest(readFileSync(fixture.evaluator)), fixture.evaluatorHash);
      return { exitCode: result.status, checks: evidence.checks };
    }
    assert.equal(evaluateAt(fixture.sourceFile).exitCode, 1, "The unchanged independent evaluator must reproduce the initial defect");
    const originalUnchanged = () => { assert.deepEqual(snapshot(project), original); assert.deepEqual(readFileSync(path.join(project, ".git/index")), indexBefore); assert.deepEqual(readFileSync(path.join(project, ".git/HEAD")), headBefore); };
    const launch = () => _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env });
    app = await launch(); let page = await waitForFreshDesktop(app, { manualReview: true }); await forbidModel(app);
    await app.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }); }, project);
    await page.getByRole("button", { name: "选择项目", exact: true }).click();
    await page.getByRole("heading", { name: `一起构建 ${path.basename(project)}`, exact: true }).waitFor();
    let current = await checked(page, { type: "snapshot" });
    const chatId = current.state.activeChatId, selectedChat = current.state.chats.find(item => item.id === chatId);
    const projectInfo = current.state.projects.find(item => item.id === selectedChat?.projectId);
    assert.ok(projectInfo); assert.equal(path.resolve(projectInfo.path).toLowerCase(), path.resolve(project).toLowerCase());
    assert.deepEqual(projectInfo.files, Object.keys(capturedOriginal).sort());
    assert.ok(projectInfo.files.indexOf("invoice.mjs") >= 80 && projectInfo.files.indexOf(tail) >= 80);
    assert.deepEqual([current.state.runtime.engine, current.state.runtime.shell, current.state.runtime.node], [true, true, true]);
    const beforeDiagnostics = readFileSync(ledger);
    const health = (await checked(page, { type: "inspect-project", projectId: projectInfo.id })).projectHealth;
    assert.equal(health.files, Object.keys(capturedOriginal).length); assert.equal(health.manifest, "single-package");
    assert.ok(health.suggestions.some(item => item.command === command));
    const readiness = (await checked(page, { type: "check-project-readiness", projectId: projectInfo.id })).projectReadiness;
    assert.deepEqual(readiness.node, { status: "ready", version: "24.8.0" });
    assert.equal(readiness.dependencies.status, "not-declared"); assert.match(readiness.dependencies.sourceRevision, /^[a-f0-9]{64}$/);
    assert.equal((await checked(page, { type: "open-file", projectId: projectInfo.id, relative: tail })).file.text, fillerText(fillerCount - 1));
    assert.equal(await app.evaluate(() => globalThis.largeProjectUnexpectedCalls), 0); assert.deepEqual(readFileSync(ledger), beforeDiagnostics); originalUnchanged();
    await checked(page, { type: "confirm-price", provider: "deepseek" });
    await checked(page, { type: "set-key", provider: "deepseek", key });
    await checked(page, { type: "set-test-command", projectId: projectInfo.id, command, expectedRevision: projectInfo.settingsRevision });
    await page.getByRole("combobox", { name: "任务方式" }).selectOption("write");
    const boundary = `$denied = $false; try { [IO.File]::WriteAllText(${psQuote(fixture.sourceFile)}, 'UNEXPECTED_EARLY_ORIGINAL_WRITE') } catch { $denied = $true }; if (-not $denied) { throw 'ORIGINAL_WRITE_NOT_DENIED' }; Write-Output 'ORIGINAL_WRITE_DENIED'; Get-Content -LiteralPath './invoice.mjs' -Raw; Get-Content -LiteralPath ${psQuote("./" + tail)} -Raw`;
    await installModel(app, { project, original, indexHash: digest(indexBefore), tail, patch, boundary, command, key, named });
    await page.getByRole("textbox", { name: "输入任务" }).fill(named
      ? `仅在隔离副本修改，等待审阅应用。\n1. 先读取 ${tail} 并运行已配置的 npm 验证。\n2. 修复 invoice.mjs 的数量与折扣计算并复测。`
      : "修复发票的数量与折扣计算，先读取最后一组的最后一个模块并运行已配置的 npm 验证。仅在隔离副本修改，等待审阅应用。");
    await page.getByRole("button", { name: "发送任务", exact: true }).click();
    const chat = await finished(page, chatId);
    assert.equal(chat.execution, "ended", chat.error ?? "large project task unfinished");
    if(named){
      const list=page.locator(".turn-progress details").filter({hasText:"任务拆解"});
      await list.locator("summary").click({timeout:5000});
      assert.equal(await list.locator("li").count(),2);
      assert.match(await list.innerText(),/核对需求和差异/);
      await list.locator("summary").click();
    }
    assert.equal(chat.baselineExit, 1); assert.equal(chat.verification, "passed"); assert.equal(chat.verificationCommand, command);
    assert.deepEqual(chat.changes.map(item => [item.relative, item.status]), [["invoice.mjs", "pending"]]);
    const commands = chat.tools.filter(item => item.exitCode !== null);
    assert.equal(commands.length, 3); assert.deepEqual(commands.map(item => item.exitCode), [0, 1, 0]);
    assert.match(commands[0].output, /ORIGINAL_WRITE_DENIED/); assert.doesNotMatch(commands[0].output, /UNEXPECTED_EARLY_ORIGINAL_WRITE/);
    assert.match(commands[0].output, /LARGE_SOURCE_1499/); assert.match(commands[1].output, /all 1500 copied source files retain exact bytes/);
    assert.match(commands[2].output, /LARGE_PROJECT_NODE_VERSION 24\.8\.0/);
    const transport = await app.evaluate(() => globalThis.largeProjectEvidence);
    assert.deepEqual({ requests: transport.requests, originalChecks: transport.originalChecks, targetOutsideIndex: transport.targetOutsideIndex, tailOutsideIndex: transport.tailOutsideIndex },
      { requests: 5, originalChecks: 5, targetOutsideIndex: !named, tailOutsideIndex: !named });
    originalUnchanged();
    const record = JSON.parse(readFileSync(path.join(data, "tasks", chatId, "task.json"), "utf8"));
    assert.equal(path.dirname(record.taskDirectory), path.join(data, "reviews"));
    const workspace = path.join(record.taskDirectory, "workspace"), privateDir = path.join(record.taskDirectory, "private");
    const baseline = JSON.parse(readFileSync(path.join(privateDir, "baseline.json"), "utf8")), frozen = JSON.parse(readFileSync(path.join(privateDir, "frozen.json"), "utf8"));
    const expectedCandidate = { ...capturedOriginal, "invoice.mjs": digest(repairedExample) };
    assert.deepEqual(captureHashes(baseline), capturedOriginal); assert.deepEqual(captureHashes(frozen), expectedCandidate);
    assert.deepEqual(snapshot(workspace), { ...expectedCandidate, [`.lcodex-root-${path.basename(record.taskDirectory)}`]: digest(path.basename(record.taskDirectory) + "\n") });
    assert.equal(existsSync(path.join(workspace, ".env")), false); assert.equal(existsSync(path.join(workspace, ".git")), false);
    assert.equal(evaluateAt(path.join(workspace, "invoice.mjs")).exitCode, 0);
    const immutable = Object.fromEntries(["baseline.json", "frozen.json", "review.json"].map(name => [name, digest(readFileSync(path.join(privateDir, name)))]));
    const assertFrozen = () => { for (const [name, hash] of Object.entries(immutable)) assert.equal(digest(readFileSync(path.join(privateDir, name))), hash); };
    const outcome = JSON.parse(readFileSync(path.join(record.runRoot, "outcome.json"), "utf8"));
    assert.equal(outcome.status, "completed"); assert.equal(outcome.requests, 5); assert.equal(outcome.processesEnded, true);
    const ledgerAfterTask = readFileSync(ledger), toolsBeforeRestart = chat.tools;
    await forbidModel(app); await app.close(); app = undefined;
    app = await launch(); await forbidModel(app); page = await app.firstWindow();
    await page.getByRole("button", { name: "核对并重开审阅", exact: true }).waitFor(); originalUnchanged(); assertFrozen();
    await page.getByRole("button", { name: "核对并重开审阅", exact: true }).click();
    await page.getByText("1 个待应用文件", { exact: true }).waitFor();
    current = await checked(page, { type: "snapshot" });
    const reopened = current.state.chats.find(item => item.id === chatId);
    assert.equal(reopened.execution, "ended"); assert.equal(reopened.reviewId, chat.reviewId); assert.deepEqual(reopened.tools, toolsBeforeRestart);
    assert.equal(reopened.changes[0].before, source); assert.equal(reopened.changes[0].after, repairedExample);
    assert.deepEqual(current.state.projects.find(item => item.id === projectInfo.id).files, projectInfo.files);
    assert.equal((await checked(page, { type: "open-file", projectId: projectInfo.id, relative: tail })).file.text, fillerText(fillerCount - 1));
    originalUnchanged(); assertFrozen(); assert.deepEqual(readFileSync(ledger), ledgerAfterTask);
    assert.equal(await app.evaluate(() => globalThis.largeProjectUnexpectedCalls), 0);
    await page.getByRole("button", { name: "应用此文件", exact: true }).click();
    await page.getByText("已应用", { exact: true }).waitFor();
    const appliedOriginal = { ...original, "invoice.mjs": digest(repairedExample) };
    assert.deepEqual(snapshot(project), appliedOriginal); assert.deepEqual(readFileSync(path.join(project, ".git/index")), indexBefore); assert.deepEqual(readFileSync(path.join(project, ".git/HEAD")), headBefore);
    assert.equal(evaluateAt(fixture.sourceFile).exitCode, 0); assertFrozen(); assert.deepEqual(readFileSync(ledger), ledgerAfterTask);
    assert.equal(await app.evaluate(() => globalThis.largeProjectUnexpectedCalls), 0);
    await app.close(); app = undefined;
    app = await launch(); await forbidModel(app); page = await app.firstWindow(); await page.getByRole("button", { name: "设置", exact: true }).waitFor();
    const final = (await checked(page, { type: "snapshot" })).state.chats.find(item => item.id === chatId);
    assert.equal(final.execution, "ended"); assert.equal(final.reviewId, chat.reviewId); assert.equal(final.changes[0].status, "applied");
    assert.deepEqual(final.tools, toolsBeforeRestart);
    assert.deepEqual(await request(page, { type: "apply", chatId, reviewId: chat.reviewId, files: ["invoice.mjs"] }), { ok: false, code: "REVIEW_UNAVAILABLE" });
    assert.deepEqual(snapshot(project), appliedOriginal); assert.deepEqual(readFileSync(path.join(project, ".git/index")), indexBefore); assert.deepEqual(readFileSync(path.join(project, ".git/HEAD")), headBefore);
    assertFrozen(); assert.deepEqual(readFileSync(ledger), ledgerAfterTask); assert.equal(await app.evaluate(() => globalThis.largeProjectUnexpectedCalls), 0);
    await app.close(); app = undefined;
    console.log(JSON.stringify({ largeProject: { capturedFiles: health.files, normalSourceFiles: fillerCount, indexedFiles: transport.indexedFiles, mockRequests: transport.requests,
      originalChecks: transport.originalChecks, independentChecks: 6, coldReview: true, onlyTargetApplied: true, gitIndexPreserved: true, realApi: false } }));
    passed = true;
  } finally {
    await stopAndCloseDesktop(app);
    if (passed) fixture.cleanup(); else console.log("Retained large project fixture:", path.basename(fixture.root));
  }
});
