import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { readOwnedEngineExit } from "../dist/validation/owned-engine.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";

// Electron, the pinned engine, MXC, project snapshots and review application are
// real. This fixture owns every project/file below its run root; provider
// responses, credentials, usage and USD reservations are entirely synthetic.
const key = "sk-proj-desktop-continuation-" + "synthetic".repeat(8);
const callId = "desktop-original-append";
const originalText = "ORIGINAL_BASELINE\n";
const futureCommand = "Write-Output 'SYNTHETIC_FUTURE_VERIFICATION'; exit 0";
const hash = value => createHash("sha256").update(value).digest("hex");
const snapshot = page => page.evaluate(() => window.lcodex.request({ type: "snapshot" }));
const activeChat = reply => reply.state.chats.find(chat => chat.id === reply.state.activeChatId);
const records = file => readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function request(page, command) {
  const reply = await page.evaluate(command => window.lcodex.request(command), command);
  assert.equal(reply.ok, true, reply.code); return reply;
}

function fixture() {
  const run = createRunDirectory("desktop resume work"), project = path.join(run.root, "synthetic project");
  mkdirSync(project); mkdirSync(path.join(run.root, "temp"));
  writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "continuation-fixture", private: true, type: "module" }));
  writeFileSync(path.join(project, "effect.txt"), originalText);
  const marker = "DESKTOP_APPEND_ONCE_" + randomUUID();
  const command = "Add-Content -LiteralPath './effect.txt' -Value '" + marker + "'; Get-Content -LiteralPath './effect.txt' -Raw";
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(name.toUpperCase())));
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: path.join(run.root, "temp"), TMP: path.join(run.root, "temp") });
  return { run, project, marker, command, env, ledgerFile: path.join(run.root, "desktop/openai-usage-usd.jsonl") };
}

async function installMock(app, f, closed = false) {
  await app.evaluate((_electron, data) => {
    globalThis.continuationFixture = { phase: data.closed ? "closed" : "source", requests: [], errors: [], held: null, release: null };
    globalThis.fetch = async (url, init) => {
      const state = globalThis.continuationFixture;
      try {
        if (url !== "https://api.openai.com/v1/responses" || init.headers.Authorization !== "Bearer " + data.key) throw new Error("TEST_PROVIDER_MISMATCH");
        const body = JSON.parse(init.body), phase = state.phase;
        state.requests.push({ phase, toolCount: body.tools.length, bytes: Buffer.byteLength(init.body) });
        if (body.model !== "gpt-6.2-astra" || body.store !== false || body.service_tier !== "default") throw new Error("TEST_MODEL_MISMATCH");
        if (phase === "closed" || state.requests.length !== (phase === "work" ? 2 : phase === "done" ? 3 : 1)) throw new Error("TEST_UNEXPECTED_MODEL_REQUEST");
        if (phase === "source" && !JSON.stringify(body.input).includes(data.command)) throw new Error("TEST_FROZEN_VERIFICATION_MISSING");
        if (phase === "new-task" && !body.instructions?.includes(`Configured verification command (exact cmd): ${JSON.stringify(data.futureCommand)}`)) throw new Error("TEST_NEW_VERIFICATION_MISSING");
        if (phase === "work") {
          if (!body.tools.length || !JSON.stringify(body.input).includes("SECOND_READ")) throw new Error("TEST_STEER_NOT_DELIVERED");
          const calls = body.input.filter(item => item.type === "function_call" && item.call_id === data.callId);
          const outputs = body.input.filter(item => item.type === "function_call_output" && item.call_id === data.callId);
          if (calls.length !== 1 || outputs.length !== 1 || JSON.parse(calls[0].arguments).cmd !== data.command ||
            typeof outputs[0].output !== "string" || outputs[0].output.split(data.marker).length !== 2) throw new Error("TEST_PRIOR_TOOL_EVIDENCE_MISMATCH");
        }
        let onAbort;
        try {
          await new Promise((resolve, reject) => {
            onAbort = () => reject(new Error("TEST_MODEL_REQUEST_ABORTED"));
            if (init.signal?.aborted) { onAbort(); return; }
            state.held = phase; state.release = resolve;
            init.signal?.addEventListener("abort", onAbort, { once: true });
          });
        } finally {
          if (onAbort) init.signal?.removeEventListener("abort", onAbort);
          state.release = null; state.held = null; if (phase === "work") state.phase="done";
        }
        const item = phase === "work"
          ? { id: "read-item", type: "function_call", call_id: "check-read", name: "exec_command", status: "completed", arguments: JSON.stringify({ cmd: "Get-Content effect.txt" }) }
          : phase === "source"
          ? { id: "source-item", type: "function_call", call_id: data.callId, name: "exec_command", status: "completed", arguments: JSON.stringify({ cmd: data.command }) }
          : { id: "summary-item", type: "message", role: "assistant", status: "completed",
              content: [{ type: "output_text", text: phase === "new-task" ? "新用户任务已读取新的验证配置，未执行工具。" : "已记录一次隔离副本操作：" + data.marker + "。没有重复执行；原项目仍等待审阅。", annotations: [] }] };
        const response = { id: "mock-" + crypto.randomUUID(), object: "response", model: body.model, status: "completed", output: [item],
          usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, output_tokens_details: { reasoning_tokens: 0 } } };
        const part = item.content?.[0];
        const events = [{ type: "response.created", response: { ...response, status: "in_progress", output: [] } },
          { type: "response.output_item.added", output_index: 0, item: part ? { ...item, status: "in_progress", content: [] } : item }];
        if (part) events.push(
          { type: "response.content_part.added", output_index: 0, item_id: item.id, content_index: 0, part: { ...part, text: "" } },
          { type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: part.text },
          { type: "response.output_text.done", output_index: 0, item_id: item.id, content_index: 0, text: part.text },
          { type: "response.content_part.done", output_index: 0, item_id: item.id, content_index: 0, part });
        events.push({ type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response });
        return new Response(events.map((event, sequence_number) =>
          "event: " + event.type + "\ndata: " + JSON.stringify({ ...event, sequence_number }) + "\n\n").join(""),
        { headers: { "content-type": "text/event-stream" } });
      } catch (error) { state.errors.push(error.message); throw error; }
    };
  }, { key, marker: f.marker, command: f.command, futureCommand, callId, closed });
}

async function launch(f, fresh) {
  const app = await _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env: f.env });
  try {
    await installMock(app, f, !fresh);
    const page = fresh ? await waitForFreshDesktop(app) : await app.firstWindow();
    await page.waitForFunction(() => !!window.lcodex);
    return { app, page };
  } catch (error) { await stopAndCloseDesktop(app); throw error; }
}

async function waitState(page, chatId, execution, idle = false) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const reply = await snapshot(page); assert.equal(reply.ok, true, reply.code);
    const chat = reply.state.chats.find(chat => chat.id === chatId);
    if (chat?.execution === execution && (!idle || !reply.state.busy)) return chat;
    if (chat && ["failed", "stopped", "reconcile"].includes(chat.execution) && chat.execution !== execution) {
      throw new Error("TEST_UNEXPECTED_TASK_STATE_" + chat.execution + "_" + chat.error);
    }
    await delay(75);
  }
  throw new Error("TEST_DESKTOP_CONTINUATION_TIMEOUT_" + execution);
}

async function waitHeld(app, phase) {
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    const state = await app.evaluate(() => ({ held: globalThis.continuationFixture.held, errors: globalThis.continuationFixture.errors }));
    assert.deepEqual(state.errors, []);
    if (state.held === phase) return;
    await delay(75);
  }
  throw new Error("TEST_MODEL_HOLD_TIMEOUT_" + phase);
}
const releaseMock = app => app.evaluate(() => globalThis.continuationFixture?.release?.());
const modelStats = app => app.evaluate(() => ({ requests: globalThis.continuationFixture.requests, errors: globalThis.continuationFixture.errors }));

async function beginPaused(app, page, f) {
  await app.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }); }, f.project);
  await request(page, { type: "choose-project" });
  let chat = activeChat(await snapshot(page));
  await request(page, { type: "set-provider", provider: "openai" });
  await request(page, { type: "set-key", provider: "openai", key });
  await request(page, { type: "configure-budget", provider: "openai", totalMicros: 10_000_000, trialMicros: 5_000_000 });
  await request(page, { type: "confirm-price", provider: "openai" });
  await request(page, { type: "set-mode", chatId: chat.id, mode: "write" });
  const projectSettings = (await snapshot(page)).state.projects.find(project => project.id === chat.projectId);
  const configured = await request(page, { type: "set-test-command", projectId: chat.projectId, command: f.command, expectedRevision: projectSettings.settingsRevision });
  const verification = { revision: configured.state.projects.find(project => project.id === chat.projectId).settingsRevision, command: f.command };
  assert.match(verification.revision, /^[a-f0-9]{64}$/);
  await request(page, { type: "send", profile:"standard", chatId: chat.id, text: "在隔离副本中追加一次合成标记，读回后说明结果；原项目需审阅后才应用。" });
  await waitHeld(app, "source");
  await page.getByRole("button", { name: "在下个安全点暂停", exact: true }).click();
  await page.waitForFunction(async () => (await window.lcodex.request({ type: "snapshot" })).state.taskPause === "requested");
  const waiting = await snapshot(page);
  assert.equal(activeChat(waiting).execution, "running", "An in-flight model request is only pause-requested, not already paused");
  assert.equal(waiting.state.budget.pending, 1);
  assert.equal((await modelStats(app)).requests.length, 1);
  assert.equal(readFileSync(path.join(f.project, "effect.txt"), "utf8"), originalText);
  await releaseMock(app);
  chat = await waitState(page, chat.id, "paused");
  await page.getByRole("button", { name: "继续生成说明", exact: true }).waitFor();
  assert.equal((await snapshot(page)).state.budget.pending, 0);
  const stats = await modelStats(app); assert.deepEqual(stats.errors, []); assert.equal(stats.requests.length, 1);
  assert.equal(chat.tools.filter(tool => tool.status === "completed").length, 1);
  assert.equal(chat.changes.length, 0, "The live write snapshot is not sealed for review before summary continuation");
  const chatRoot = path.join(f.run.root, "desktop/tasks", chat.id), task = JSON.parse(readFileSync(path.join(chatRoot, "task.json"), "utf8"));
  const context = JSON.parse(readFileSync(path.join(task.runRoot, "task-budget.json"), "utf8"));
  const source = JSON.parse(readFileSync(path.join(task.runRoot, "outcome.json"), "utf8"));
  assert.equal(source.status, "paused"); assert.equal(source.processesEnded, true); assert.equal(source.requests, 1);
  const configBytes = readFileSync(path.join(task.runRoot, "task-config.json")), config = JSON.parse(configBytes);
  assert.deepEqual(config, { version: 1, projectId: chat.projectId, projectRoot: path.resolve(f.project), mode: "write", verification,
    limits: { requests: 40, tools: 100, toolRounds: 40, consecutiveFailures: 4, durationMs: 1_800_000, commandMs: 120_000 } });
  assert.equal(task.taskConfigSha256, hash(configBytes)); assert.equal(source.taskConfigSha256, hash(configBytes));
  assert.equal(chat.verificationCommand, f.command);
  assert.equal(chat.verification, "passed");
  const workspace = path.join(task.taskDirectory, "workspace"), effects = readFileSync(path.join(workspace, "effect.txt"));
  assert.deepEqual(effects.toString("utf8").trimEnd().split(/\r?\n/), ["ORIGINAL_BASELINE", f.marker]);
  return { chat, task, context };
}

async function closePaused(app, page, chatId) {
  await app.evaluate(({ BrowserWindow, dialog }) => {
    globalThis.continuationCloseWarnings = 0;
    dialog.showMessageBox = async () => { globalThis.continuationCloseWarnings++; return { response: 0, checkboxChecked: false }; };
    BrowserWindow.getAllWindows()[0].close();
  });
  await waitState(page, chatId, "reconcile", true);
  const warningDeadline = Date.now() + 5000;
  while (await app.evaluate(() => globalThis.continuationCloseWarnings === 0)) {
    assert.ok(Date.now() < warningDeadline, "The first paused close must explain the retained reconciliation state");
    await delay(25);
  }
  assert.equal(await app.evaluate(() => globalThis.continuationCloseWarnings), 1);
  await app.close();
}

function verifyOwners(directory) {
  for (const name of readdirSync(directory)) {
    const file = path.join(directory, name), info = lstatSync(file); assert.equal(info.isSymbolicLink(), false);
    if (info.isDirectory()) {
      if (name.startsWith("owner-") && existsSync(path.join(file, "request.json"))) assert.equal(readOwnedEngineExit(file)?.processesEnded, true);
      verifyOwners(file);
    }
  }
}

async function finish(app) {
  if (!app || app.process().exitCode !== null || app.process().signalCode !== null) return;
  await releaseMock(app).catch(() => {});
  const page = await app.firstWindow(), reply = await snapshot(page), paused = reply.ok && reply.state.chats.find(chat => chat.execution === "paused");
  if (paused) await closePaused(app, page, paused.id);
  else await stopAndCloseDesktop(app);
}


for (const autoApply of [false,true]) test("explicit continuation accepts a new instruction and reads the existing isolated edit without replay · "+(autoApply?"automatic":"manual"), {timeout:140000}, async () => {
  const f = fixture(); let app, passed=false;
  try {
    let page; ({app,page} = await launch(f,true));
    if(!autoApply) await request(page,{type:"set-auto-apply",enabled:false});
    assert.equal((await snapshot(page)).state.autoApply,autoApply);
    const {chat,task,context}=await beginPaused(app,page,f);
    await app.evaluate(() => { globalThis.continuationFixture.phase = "work"; });
    await request(page,{type:"continue-work", chatId:chat.id, text:"SECOND_READ"});
    await waitHeld(app,"work");
    await releaseMock(app);
    await waitHeld(app,"done");
    await releaseMock(app);
    const ended = await waitState(page,chat.id,"ended",true);
    assert.equal(ended.verification,"passed");
    assert.equal(ended.tools.length,2);
    assert.equal(ended.changes.length,1);
    assert.equal(ended.changes[0].after.split(f.marker).length,2);
    const actual=readFileSync(path.join(f.project,"effect.txt"),"utf8");
    if(autoApply) {
      assert.equal(ended.stats.autoApply,"applied");
      assert.equal(actual,ended.changes[0].after);
      assert.deepEqual(actual.trimEnd().split(/\r?\n/),["ORIGINAL_BASELINE",f.marker]);
    } else assert.equal(actual,originalText);
    assert.deepEqual(JSON.parse(readFileSync(path.join(task.runRoot,"task-budget.json"),"utf8")),context);
    assert.equal((await modelStats(app)).requests.length,3);
    assert.equal((await modelStats(app)).errors.length,0);
    passed=true;
  } finally { await finish(app); if(passed) f.run.cleanup(); }
});
