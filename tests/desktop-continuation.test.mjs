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
  const run = createRunDirectory("desktop continuation"), project = path.join(run.root, "synthetic project");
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
        if (phase === "closed" || state.requests.length !== (phase === "summary" ? 2 : 1)) throw new Error("TEST_UNEXPECTED_MODEL_REQUEST");
        if (phase === "source" && !JSON.stringify(body.input).includes(data.command)) throw new Error("TEST_FROZEN_VERIFICATION_MISSING");
        if (phase === "new-task" && !body.instructions?.includes(`Configured verification command (exact cmd): ${JSON.stringify(data.futureCommand)}`)) throw new Error("TEST_NEW_VERIFICATION_MISSING");
        if (phase === "summary") {
          if (body.tools.length !== 0 || body.tool_choice !== "none") throw new Error("TEST_SUMMARY_TOOLS_EXPOSED");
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
          state.release = null; state.held = null;
        }
        const item = phase === "source"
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
    const page = fresh ? await waitForFreshDesktop(app, { manualReview: true }) : await app.firstWindow();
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
  await request(page, { type: "send", chatId: chat.id, text: "在隔离副本中追加一次合成标记，读回后说明结果；原项目需审阅后才应用。" });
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
    limits: { requests: 8, tools: 12, toolRounds: 8, consecutiveFailures: 2, durationMs: 180_000, commandMs: 45_000 } });
  assert.equal(task.taskConfigSha256, hash(configBytes)); assert.equal(source.taskConfigSha256, hash(configBytes));
  assert.equal(chat.verificationCommand, f.command);
  assert.equal(chat.verification, "passed");
  const workspace = path.join(task.taskDirectory, "workspace"), effects = readFileSync(path.join(workspace, "effect.txt"));
  assert.deepEqual(effects.toString("utf8").trimEnd().split(/\r?\n/), ["ORIGINAL_BASELINE", f.marker]);
  const protectedFiles = [...["task.json", "identity.json", "outcome.json"].map(name => path.join(chatRoot, name)),
    ...["task.json", "identity.json", "outcome.json", "paused-checkpoint.json", "task-budget.json", "task-config.json"].map(name => path.join(task.runRoot, name)),
    path.join(task.taskDirectory, "private/baseline.json")];
  const protectedBytes = new Map(protectedFiles.map(file => [file, readFileSync(file)]));
  assert.deepEqual(readFileSync(path.join(chatRoot, "outcome.json")), readFileSync(path.join(task.runRoot, "outcome.json")));
  assert.equal(records(f.ledgerFile).filter(entry => entry.type === "reserve" && entry.trial === context.trialId).length, 1);
  return { chat, chatRoot, task, context, source, workspace, effects, protectedBytes, verification, configBytes,
    limitsBytes: readFileSync(path.join(task.runRoot, "limits.jsonl")), ledgerBytes: readFileSync(f.ledgerFile) };
}

function unchangedSource(f, paused) {
  for (const [file, bytes] of paused.protectedBytes) assert.deepEqual(readFileSync(file), bytes, "Protected source changed: " + path.basename(file));
  assert.deepEqual(JSON.parse(readFileSync(path.join(paused.task.runRoot, "task-budget.json"), "utf8")), paused.context);
  assert.deepEqual(readFileSync(path.join(paused.workspace, "effect.txt")), paused.effects, "The non-idempotent append must remain a single execution");
  assert.equal(readFileSync(path.join(f.project, "effect.txt"), "utf8"), originalText);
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

test("desktop safe pause resumes one summary, preserves review and reopens the promoted result without a model call", { timeout: 240_000 }, async () => {
  const f = fixture(); let app, passed = false;
  try {
    let page; ({ app, page } = await launch(f, true));
    const paused = await beginPaused(app, page, f);
    const busySettings = await page.evaluate(({ projectId, expectedRevision }) => window.lcodex.request({ type: "set-test-command", projectId,
      command: "Write-Output 'SYNTHETIC_NEW_SETTINGS'; exit 0", expectedRevision }), { projectId: paused.chat.projectId, expectedRevision: paused.verification.revision });
    assert.deepEqual(busySettings, { ok: false, code: "TASK_ALREADY_RUNNING" });
    const configFile = path.join(paused.task.runRoot, "task-config.json");
    try {
      // Even valid JSON with changed physical bytes cannot authorize a successor.
      writeFileSync(configFile, Buffer.concat([paused.configBytes, Buffer.from(" ")]));
      const changedConfig = await page.evaluate(chatId => window.lcodex.request({ type: "continue-summary", chatId }), paused.chat.id);
      assert.deepEqual(changedConfig, { ok: false, code: "TASK_CONFIG_RECONCILE_REQUIRED" });
      assert.equal(activeChat(await snapshot(page)).execution, "paused");
      assert.equal(existsSync(path.join(paused.task.runRoot, "continuations")), false);
      assert.equal(existsSync(path.join(paused.task.runRoot, "continuation-intent.json")), false);
      assert.deepEqual(readFileSync(f.ledgerFile), paused.ledgerBytes);
      assert.deepEqual(readFileSync(path.join(paused.task.runRoot, "limits.jsonl")), paused.limitsBytes);
      assert.equal((await modelStats(app)).requests.length, 1);
    } finally { writeFileSync(configFile, paused.configBytes); }
    unchangedSource(f, paused);
    const malformed = await page.evaluate(chatId => window.lcodex.request({ type: "continue-summary", chatId, text: "untrusted replacement" }), paused.chat.id);
    assert.equal(malformed.code, "IPC_REFUSED");
    await app.evaluate((_electron, deadline) => {
      globalThis.continuationOriginalNow = Date.now; Date.now = () => deadline;
    }, paused.context.deadline);
    try {
      const expired = await page.evaluate(chatId => window.lcodex.request({ type: "continue-summary", chatId }), paused.chat.id);
      assert.equal(expired.ok, false); assert.equal(expired.code, "TASK_PAUSE_EXPIRED");
    } finally {
      await app.evaluate(() => { Date.now = globalThis.continuationOriginalNow; delete globalThis.continuationOriginalNow; });
    }
    assert.equal(activeChat(await snapshot(page)).execution, "paused");
    assert.deepEqual(readFileSync(f.ledgerFile), paused.ledgerBytes); unchangedSource(f, paused);
    assert.equal((await modelStats(app)).requests.length, 1);
    await app.evaluate(() => { globalThis.continuationFixture.phase = "summary"; });
    await page.getByRole("button", { name: "继续生成说明", exact: true }).click();
    await waitHeld(app, "summary");
    const duplicate = await page.evaluate(chatId => window.lcodex.request({ type: "continue-summary", chatId }), paused.chat.id);
    assert.equal(duplicate.ok, false); assert.equal(duplicate.code, "TASK_ALREADY_RUNNING");
    assert.equal((await modelStats(app)).requests.length, 2); unchangedSource(f, paused);
    await releaseMock(app);
    let chat = await waitState(page, paused.chat.id, "ended", true);
    const stats = await modelStats(app); assert.deepEqual(stats.errors, []); assert.equal(stats.requests.length, 2);
    assert.equal(stats.requests[1].toolCount, 0); assert.equal(chat.tools.length, 1);
    assert.equal(chat.verificationCommand, f.command); assert.equal(chat.verification, "passed");
    assert.equal(chat.messages.filter(message => message.role === "user").length, 1, "Continue is not another user-authored task");
    assert.ok(chat.messages.some(message => message.role === "assistant" && message.text.includes(f.marker)));
    assert.equal(chat.changes.length, 1); assert.equal(chat.changes[0].relative, "effect.txt"); assert.equal(chat.changes[0].status, "pending");
    assert.ok(chat.reviewId); unchangedSource(f, paused);
    const attempts = readdirSync(path.join(paused.task.runRoot, "continuations")); assert.equal(attempts.length, 1);
    const attemptRoot = path.join(paused.task.runRoot, "continuations", attempts[0]);
    const identity = JSON.parse(readFileSync(path.join(attemptRoot, "identity.json"), "utf8"));
    const outcome = JSON.parse(readFileSync(path.join(attemptRoot, "outcome.json"), "utf8"));
    assert.deepEqual(readFileSync(path.join(attemptRoot, "task-config.json")), paused.configBytes);
    assert.equal(outcome.taskConfigSha256, hash(paused.configBytes));
    assert.equal(outcome.status, "completed"); assert.equal(outcome.requests, 2); assert.equal(outcome.threadId, paused.source.threadId);
    assert.equal(identity.threadId, outcome.threadId); assert.equal(identity.turnId, outcome.turnId); assert.notEqual(identity.turnId, paused.source.turnId);
    const resultFile = path.join(paused.task.runRoot, "continuation-result.json"), promoted = readFileSync(resultFile);
    assert.deepEqual(JSON.parse(promoted.toString("utf8")), { version: 1, attempt: attempts[0],
      sourceOutcomeSha256: hash(readFileSync(path.join(paused.task.runRoot, "outcome.json"))),
      sourceIdentitySha256: hash(readFileSync(path.join(paused.task.runRoot, "identity.json"))),
      checkpointSha256: hash(readFileSync(path.join(paused.task.runRoot, "paused-checkpoint.json"))),
      intentSha256: hash(readFileSync(path.join(paused.task.runRoot, "continuation-intent.json"))),
      outcomeSha256: hash(readFileSync(path.join(attemptRoot, "outcome.json"))),
      identitySha256: hash(readFileSync(path.join(attemptRoot, "identity.json"))) });
    const limits = records(path.join(paused.task.runRoot, "limits.jsonl"));
    assert.equal(limits[0].started, paused.context.startedAt); assert.equal(limits[0].trialId, paused.context.trialId);
    assert.equal(limits.filter(entry => entry.type === "request").length, 2); assert.equal(limits.filter(entry => entry.type === "tool").length, 1);
    assert.deepEqual(readFileSync(path.join(paused.task.runRoot, "limits.jsonl")).subarray(0, paused.limitsBytes.length), paused.limitsBytes);
    assert.deepEqual(readFileSync(f.ledgerFile).subarray(0, paused.ledgerBytes.length), paused.ledgerBytes);
    assert.equal(records(f.ledgerFile).filter(entry => entry.type === "reserve" && entry.trial === paused.context.trialId).length, 2);
    const futureSettings = await request(page, { type: "set-test-command", projectId: chat.projectId, command: futureCommand, expectedRevision: paused.verification.revision });
    const futureProject = futureSettings.state.projects.find(project => project.id === chat.projectId);
    assert.equal(futureProject.testCommand, futureCommand); assert.notEqual(futureProject.settingsRevision, paused.verification.revision);
    unchangedSource(f, paused);
    const ledgerBeforeRestart = readFileSync(f.ledgerFile), reviewId = chat.reviewId;
    await app.close(); app = undefined;
    ({ app, page } = await launch(f, false));
    await page.getByRole("button", { name: "核对并重开审阅", exact: true }).waitFor();
    assert.equal(activeChat(await snapshot(page)).id, paused.chat.id);
    assert.deepEqual(await modelStats(app), { requests: [], errors: [] });
    assert.deepEqual(readFileSync(f.ledgerFile), ledgerBeforeRestart); unchangedSource(f, paused);
    try {
      writeFileSync(configFile, Buffer.concat([paused.configBytes, Buffer.from(" ")]));
      const cannotReopen = await page.evaluate(chatId => window.lcodex.request({ type: "reopen-review", chatId }), paused.chat.id);
      assert.deepEqual(cannotReopen, { ok: false, code: "TASK_CONFIG_RECONCILE_REQUIRED" });
      assert.deepEqual(await modelStats(app), { requests: [], errors: [] });
      assert.deepEqual(readFileSync(f.ledgerFile), ledgerBeforeRestart);
    } finally { writeFileSync(configFile, paused.configBytes); }
    await request(page, { type: "reopen-review", chatId: paused.chat.id });
    chat = await waitState(page, paused.chat.id, "ended", true);
    assert.equal((await snapshot(page)).state.projects.find(project => project.id === chat.projectId).testCommand, futureCommand);
    assert.equal(chat.verificationCommand, f.command, "Review recovery retains the old task's verification evidence");
    assert.equal(chat.reviewId, reviewId); assert.equal(chat.changes[0].status, "pending");
    assert.deepEqual(await modelStats(app), { requests: [], errors: [] });
    assert.deepEqual(readFileSync(f.ledgerFile), ledgerBeforeRestart); assert.deepEqual(readFileSync(resultFile), promoted); unchangedSource(f, paused);
    await request(page, { type: "apply", chatId: chat.id, reviewId: chat.reviewId, files: ["effect.txt"] });
    assert.deepEqual(readFileSync(path.join(f.project, "effect.txt")), paused.effects, "Only explicit review application changes the original project");
    assert.equal(activeChat(await snapshot(page)).changes[0].status, "applied");
    assert.deepEqual(readFileSync(f.ledgerFile), ledgerBeforeRestart); assert.deepEqual(await modelStats(app), { requests: [], errors: [] });
    await app.evaluate(() => { globalThis.continuationFixture.phase = "new-task"; });
    await request(page, { type: "send", chatId: chat.id, text: "这是显式的新任务，采用现在保存的项目验证设置。本次只确认设置，不修改文件或重复旧操作。" });
    await waitHeld(app, "new-task");
    await releaseMock(app);
    chat = await waitState(page, chat.id, "ended", true);
    const newTask = JSON.parse(readFileSync(path.join(paused.chatRoot, "task.json"), "utf8"));
    assert.notEqual(newTask.runRoot, paused.task.runRoot);
    const newConfigBytes = readFileSync(path.join(newTask.runRoot, "task-config.json")), newConfig = JSON.parse(newConfigBytes);
    assert.equal(newConfig.mode, "write"); assert.equal(newConfig.projectRoot, path.resolve(f.project));
    assert.deepEqual(newConfig.verification, { revision: futureProject.settingsRevision, command: futureCommand });
    assert.equal(newTask.taskConfigSha256, hash(newConfigBytes));
    const newContext = JSON.parse(readFileSync(path.join(newTask.runRoot, "task-budget.json"), "utf8"));
    assert.notEqual(newContext.trialId, paused.context.trialId);
    for (const [file, bytes] of paused.protectedBytes) {
      if (path.dirname(file) === paused.chatRoot) continue; // New user tasks replace only these current-task mirrors.
      assert.deepEqual(readFileSync(file), bytes);
    }
    assert.deepEqual(readFileSync(path.join(attemptRoot, "task-config.json")), paused.configBytes);
    assert.deepEqual(readFileSync(resultFile), promoted);
    assert.deepEqual(readFileSync(f.ledgerFile).subarray(0, ledgerBeforeRestart.length), ledgerBeforeRestart);
    assert.equal(records(f.ledgerFile).filter(entry => entry.type === "reserve" && entry.trial === newContext.trialId).length, 1);
    assert.deepEqual(chat.tools, paused.chat.tools, "A new task keeps historical tool records and adds no tool execution");
    assert.equal(chat.changes.length, 0); assert.equal(chat.verification, "unverified");
    assert.deepEqual(readFileSync(path.join(f.project, "effect.txt")), paused.effects);
    assert.equal((await modelStats(app)).requests.length, 1); assert.deepEqual((await modelStats(app)).errors, []);
    const ledgerAfterNewTask = readFileSync(f.ledgerFile);
    verifyOwners(f.run.root);
    await request(page, { type: "delete-chat", chatId: chat.id });
    assert.equal((await snapshot(page)).state.chats.some(item => item.id === chat.id), false);
    assert.deepEqual(readFileSync(path.join(f.project, "effect.txt")), paused.effects);
    assert.deepEqual(readFileSync(f.ledgerFile), ledgerAfterNewTask);
    await app.close(); app = undefined; passed = true;
  } finally { await finish(app); if (passed) f.run.cleanup(); else console.log("Retained desktop-continuation fixture:", path.basename(f.run.root)); }
});

test("desktop restart of a paused task requires reconciliation and never resumes a model automatically", { timeout: 180_000 }, async () => {
  const f = fixture(); let app, passed = false;
  try {
    let page; ({ app, page } = await launch(f, true));
    const paused = await beginPaused(app, page, f), ledgerBeforeRestart = readFileSync(f.ledgerFile);
    await closePaused(app, page, paused.chat.id); app = undefined;
    ({ app, page } = await launch(f, false));
    const chat = await waitState(page, paused.chat.id, "reconcile", true);
    assert.equal(chat.reviewId, null); assert.equal(chat.changes.length, 0);
    assert.equal(await page.getByRole("button", { name: "继续生成说明", exact: true }).count(), 0);
    const refused = await page.evaluate(chatId => window.lcodex.request({ type: "continue-summary", chatId }), chat.id);
    assert.equal(refused.ok, false);
    assert.equal(activeChat(await snapshot(page)).execution, "reconcile");
    assert.deepEqual(await modelStats(app), { requests: [], errors: [] });
    assert.deepEqual(readFileSync(f.ledgerFile), ledgerBeforeRestart); unchangedSource(f, paused);
    assert.equal(existsSync(path.join(paused.task.runRoot, "continuation-intent.json")), false);
    assert.equal(existsSync(path.join(paused.task.runRoot, "continuation-result.json")), false);
    const baseline = JSON.parse(readFileSync(path.join(paused.task.taskDirectory, "private/baseline.json"), "utf8"));
    assert.match(baseline.projectId, /^[a-f0-9]{64}$/);
    const lockFile = path.join(f.run.root, "desktop/reviews", baseline.projectId + ".lock"), lockBytes = readFileSync(lockFile);
    const checked = await request(page, { type: "reconcile-task", chatId: chat.id });
    assert.equal(checked.recovery.records, "verified"); assert.equal(checked.recovery.processes, "recorded-ended");
    assert.equal(checked.recovery.history, "interrupted"); assert.equal(checked.recovery.lock, "held");
    assert.deepEqual(readFileSync(lockFile), lockBytes, "Read-only reconciliation must retain the isolated task's project lock");
    assert.deepEqual(readFileSync(f.ledgerFile), ledgerBeforeRestart); unchangedSource(f, paused);
    assert.deepEqual(await modelStats(app), { requests: [], errors: [] });
    await app.close(); app = undefined; verifyOwners(f.run.root); passed = true;
  } finally { await finish(app); if (passed) f.run.cleanup(); else console.log("Retained paused-desktop fixture:", path.basename(f.run.root)); }
});
