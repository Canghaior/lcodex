import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { confirmedSessionExit, executeSession } from "../dist/src/main/engine/session.js";
import { createTaskBudgetContext, readTaskBudgetContext, TASK_BUDGET_CONTEXT_FILE, TASK_LIMITS_FILE } from "../dist/src/main/engine/task-budget-context.js";
import { localDay } from "../dist/src/main/storage/pricing.js";
import { providerProfile } from "../dist/src/shared/providers.js";
import { BudgetLedger } from "../dist/validation/budget.js";
import { desktopCommandHistory } from "../dist/validation/desktop-command-contract.js";
import { isolatedEnvironment } from "../dist/validation/isolated-env.js";
import { closeOwnedEngine, readOwnedEngineExit, spawnOwnedEngine } from "../dist/validation/owned-engine.js";
import { JsonLineRpc } from "../dist/validation/rpc.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { TaskLimits } from "../dist/validation/task-limits.js";

// Engine-only continuation proof: real pinned app-server, MXC, one real append,
// persisted history and Job ownership. Provider responses/usage/key/ledger are
// synthetic. This does not claim desktop pause UI or crash recovery is shipped.
const runtime = path.resolve(".local/releases/win-unpacked/resources/runtimes");
const engine = path.join(runtime, "codex/bin/codex.exe"), shell = path.join(runtime, "powershell/pwsh.exe"), node = path.join(runtime, "node/node.exe");
const key = "sk-local-task-continuation-" + "synthetic".repeat(4);
const sourceCall = "original-append", hostileCall = "forbidden-repeat";
const hash = value => createHash("sha256").update(value).digest("hex");
const records = file => readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
const message = text => ({ id: "summary-message", type: "message", role: "assistant", status: "completed",
  content: [{ type: "output_text", text, annotations: [] }] });
const command = (id, cmd) => ({ id: "item-" + id, type: "function_call", name: "exec_command", call_id: id, status: "completed",
  arguments: JSON.stringify({ cmd }) });

function mockResponse(model, item) {
  const response = { id: "mock-" + randomUUID(), object: "response", status: "completed", model, output: [item],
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
}

function assertToolEvidence(input, expectedCommand, marker) {
  const items = desktopCommandHistory(input);
  const calls = items.filter(item => item.type === "function_call" && item.call_id === sourceCall);
  const outputs = items.filter(item => item.type === "function_call_output" && item.call_id === sourceCall);
  assert.equal(calls.length, 1); assert.equal(outputs.length, 1);
  assert.equal(JSON.parse(calls[0].arguments).cmd, expectedCommand);
  assert.equal(typeof outputs[0].output, "string");
  assert.equal(outputs[0].output.split(marker).length - 1, 1, "The actual completed append result must be preserved once");
  assert.equal(items.some(item => item.call_id === hostileCall), false);
}

function ownedRollout(home, candidate) {
  assert.equal(typeof candidate, "string");
  const ordinary = value => path.resolve(process.platform === "win32" && /^\\\\\?\\[a-z]:\\/i.test(value) ? value.slice(4) : value);
  const expectedHome = ordinary(home), expected = ordinary(candidate), actual = ordinary(realpathSync.native(candidate));
  assert.equal(ordinary(realpathSync.native(home)).toLowerCase(), expectedHome.toLowerCase());
  assert.equal(actual.toLowerCase(), expected.toLowerCase());
  const relative = path.relative(expectedHome, actual);
  assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
  const info = lstatSync(actual); assert.ok(info.isFile()); assert.equal(info.nlink, 1); assert.ok(info.size < 2 * 1024 * 1024);
  return actual;
}

function ownedFiles(directory) {
  return readdirSync(directory).flatMap(name => {
    const file = path.join(directory, name), info = lstatSync(file);
    assert.equal(info.isSymbolicLink(), false);
    if (info.isDirectory()) return ownedFiles(file);
    assert.ok(info.isFile()); return [file];
  });
}

// A fresh actual engine reads both turns without a credential or execution API.
// Every model route and every server-requested action stays closed throughout.
async function readNativeHistory(f, threadId) {
  const root = path.join(f.root, "history-checks", randomUUID()); mkdirSync(root, { recursive: true });
  let requests = 0, replay = 0, owner, closed, rpc;
  const gateway = createServer((_request, response) => { requests++; response.writeHead(403).end(); });
  await new Promise((resolve, reject) => { gateway.once("error", reject); gateway.listen(0, "127.0.0.1", resolve); });
  try {
    owner = spawnOwnedEngine({ engine, shell, root, cwd: f.workspace,
      env: { ...isolatedEnvironment(f.runtimeRoot, process.env), CODEX_HOME: f.historyHome, LCODEX_WORKFLOW_TOKEN: randomUUID() },
      args: ["app-server", "--listen", "stdio://", "--strict-config", "-c",
        "model_providers.workflow.base_url=" + JSON.stringify("http://127.0.0.1:" + gateway.address().port + "/v1")] });
    closed = new Promise(resolve => owner.child.once("close", resolve)); owner.child.stderr.resume();
    rpc = new JsonLineRpc(owner.child.stdout, owner.child.stdin, 15_000, 1_048_576, method => {
      if (["turn/started", "item/started", "item/commandExecution/outputDelta"].includes(method)) replay++;
    }, true);
    owner.child.once("error", () => rpc.abort(new Error("TEST_HISTORY_START_FAILED")));
    await rpc.request("initialize", { clientInfo: { name: "lcodex_continuation_regression", version: "1.0.0" } }); rpc.notify("initialized", {});
    const read = await rpc.request("thread/read", { threadId, includeTurns: true });
    assert.equal(read.thread.id, threadId); assert.ok(Array.isArray(read.thread.turns));
    return read.thread;
  } finally {
    try {
      rpc?.abort(new Error("TEST_HISTORY_FINISHED")); owner?.child.stdin.end();
      if (owner && closed) assert.equal((await closeOwnedEngine(owner, closed)).report?.processesEnded, true);
      assert.equal(requests, 0); assert.equal(replay, 0); assert.equal(rpc?.deniedServerRequests, 0);
    } finally { gateway.closeAllConnections(); await new Promise(resolve => gateway.close(resolve)); }
  }
}

function assertCounts(f, requests) {
  assert.deepEqual(readTaskBudgetContext(f.root, f.binding), f.context);
  const limits = new TaskLimits(path.join(f.root, TASK_LIMITS_FILE), Date.now, f.context.trialId);
  try {
    assert.equal(limits.trial(), f.context.trialId); assert.equal(limits.window().deadline, f.context.deadline);
    const summary = limits.summary();
    assert.equal(summary.requests, requests); assert.equal(summary.tools, 1); assert.equal(summary.toolRounds, 1);
    assert.equal(summary.pending, 0); assert.equal(summary.queued, 0); assert.equal(summary.halted, null);
  } finally { limits.close(); }
  const reservations = records(f.ledgerFile).filter(entry => entry.type === "reserve");
  assert.equal(reservations.length, requests); assert.ok(reservations.every(entry => entry.trial === f.context.trialId));
  assert.equal(f.ledger.summary().requests, requests); assert.equal(f.ledger.summary().pending, 0);
  assert.equal(f.ledger.summary().unknownMicros, 0); assert.equal(f.ledger.summary().overrun, false);
}

for (const hostile of [false, true]) test("original task pauses before HTTP and resumes only its summary (hostile=" + hostile + ")", { timeout: 180_000 }, async t => {
  const run = createRunDirectory("task continuation"), root = path.join(run.root, randomUUID()), taskId = randomUUID();
  const runtimeRoot = path.join(run.root, taskId), workspace = path.join(runtimeRoot, "workspace"), privateDir = path.join(runtimeRoot, "private");
  const original = path.join(run.root, "original"), historyHome = path.join(root, "home"), rootMarker = ".lcodex-continuation-root";
  for (const directory of [root, runtimeRoot, workspace, privateDir, original]) mkdirSync(directory);
  const originalText = "ORIGINAL_UNCHANGED\n", marker = "APPEND_ONCE_" + randomUUID();
  writeFileSync(path.join(workspace, rootMarker), "synthetic protected root\n");
  writeFileSync(path.join(original, "effect.txt"), originalText);
  const appendCommand = "Add-Content -LiteralPath './effect.txt' -Value '" + marker + "'; Get-Content -LiteralPath './effect.txt' -Raw";
  const profile = providerProfile("openai"), ledgerFile = path.join(privateDir, "mock-usage.jsonl");
  BudgetLedger.initialize(ledgerFile, { totalMicros: 10_000_000, trialMicros: 5_000_000, requestsPerTrial: 8 }, "personal", "USD");
  const ledger = new BudgetLedger(ledgerFile, "personal", "USD");
  let passed = false;
  try {
    const binding = { taskId, chatId: randomUUID(), projectId: randomUUID(), projectLockId: hash(randomUUID()),
      provider: "openai", model: profile.id, currency: "USD", ledgerIdentity: ledger.identity() };
    const context = createTaskBudgetContext(root, binding), f = { root, runtimeRoot, workspace, privateDir, original, historyHome, ledger, ledgerFile, binding, context };
    const shared = { provider: "openai", engine, shell, node, workspace, privateDir, original, rootMarker, runtimeRoot, historyHome,
      budgetBinding: binding, readOnlyAssets: [], readOnlyDirectories: [], mode: "write", testCommand: "", key, ledger, priceConfirmedOn: localDay() };
    const fetchErrors = [], pauseObservations = [], initialEvents = [], continuationEvents = [];
    let pauseWanted = false, modelRequests = 0;
    const source = await executeSession({ ...shared, root, signal: new AbortController().signal,
      prompt: "Append the one synthetic evidence marker to effect.txt exactly once, read it back, then explain the observed result.",
      onIdentity: (threadId, turnId) => writeFileSync(path.join(root, "identity.json"), JSON.stringify({ threadId, turnId }), { flag: "wx" }),
      onEvent: (method, params) => {
        initialEvents.push({ method, itemType: params?.item?.type, id: params?.item?.id });
        if (method === "item/completed" && params?.item?.type === "commandExecution" && params.item.id === sourceCall && params.item.exitCode === 0) pauseWanted = true;
      },
      pauseForSummary: () => {
        if (pauseWanted) pauseObservations.push({ pending: ledger.summary().pending,
          requests: records(path.join(root, TASK_LIMITS_FILE)).filter(entry => entry.type === "request").length });
        return pauseWanted;
      },
      fetchImpl: async (url, init) => {
        try {
          assert.equal(url, profile.endpoint); assert.equal(++modelRequests, 1, "The paused second local request must never reach the provider");
          assert.equal(JSON.parse(init.body).model, profile.id);
          return mockResponse(profile.id, command(sourceCall, appendCommand));
        } catch (error) { fetchErrors.push(error.message); throw error; }
      } });
    writeFileSync(path.join(root, "outcome.json"), JSON.stringify(source), { flag: "wx" });
    assert.deepEqual(fetchErrors, []); assert.equal(source.status, "paused", JSON.stringify(source));
    assert.equal(source.processesEnded, true); assert.equal(confirmedSessionExit(source), true);
    assert.equal(source.requests, 1); assert.equal(modelRequests, 1); assert.deepEqual(pauseObservations, [{ pending: 0, requests: 1 }]);
    assert.equal(initialEvents.filter(event => event.method === "item/completed" && event.itemType === "commandExecution").length, 1);
    assertCounts(f, 1);
    const effects = readFileSync(path.join(workspace, "effect.txt"));
    assert.deepEqual(effects.toString("utf8").trimEnd().split(/\r?\n/), [marker]);
    const originalHistory = await readNativeHistory(f, source.threadId);
    assert.equal(originalHistory.turns.length, 1); assert.equal(originalHistory.turns[0].id, source.turnId);
    assert.equal(originalHistory.turns[0].status, "interrupted");
    const rolloutPath = ownedRollout(historyHome, originalHistory.path), originalRollout = readFileSync(rolloutPath);
    assert.equal(records(rolloutPath)[0].payload.cli_version, "0.162.0");
    assertToolEvidence(records(rolloutPath).filter(entry => entry.type === "response_item").map(entry => entry.payload), appendCommand, marker);
    const protectedFiles = ["identity.json", "outcome.json", "paused-checkpoint.json", TASK_BUDGET_CONTEXT_FILE];
    const protectedBytes = new Map(protectedFiles.map(relative => [relative, readFileSync(path.join(root, relative))]));
    const oldLimits = readFileSync(path.join(root, TASK_LIMITS_FILE)), oldLedger = readFileSync(ledgerFile);
    const assertRefusedWithoutExecution = async requestedWorkspace => {
      const deniedRoot = path.join(root, "continuations", randomUUID()); mkdirSync(deniedRoot, { recursive: true });
      const beforeLedger = readFileSync(ledgerFile), beforeLimits = readFileSync(path.join(root, TASK_LIMITS_FILE));
      const beforeRollout = readFileSync(rolloutPath), intentFile = path.join(root, "continuation-intent.json");
      const beforeIntent = existsSync(intentFile) ? readFileSync(intentFile) : undefined;
      let launches = 0, requests = 0, identities = 0;
      await assert.rejects(executeSession({ ...shared, root: deniedRoot, budgetRoot: root, workspace: requestedWorkspace,
        resume: { threadId: source.threadId, turnId: source.turnId, paused: true },
        prompt: "Only summarize the existing original task.", signal: new AbortController().signal,
        onIdentity: () => { identities++; }, onEvent() {},
        spawnImpl: () => { launches++; throw new Error("TEST_UNEXPECTED_ENGINE_START"); },
        fetchImpl: async () => { requests++; throw new Error("TEST_UNEXPECTED_MODEL_REQUEST"); },
      }), { message: "TASK_CONTINUATION_REFUSED" });
      assert.equal(launches, 0); assert.equal(requests, 0); assert.equal(identities, 0);
      assert.deepEqual(readFileSync(ledgerFile), beforeLedger); assert.deepEqual(readFileSync(path.join(root, TASK_LIMITS_FILE)), beforeLimits);
      assert.deepEqual(readFileSync(rolloutPath), beforeRollout);
      for (const [relative, bytes] of protectedBytes) assert.deepEqual(readFileSync(path.join(root, relative)), bytes);
      if (beforeIntent) assert.deepEqual(readFileSync(intentFile), beforeIntent);
      else assert.equal(existsSync(intentFile), false, "A wrong workspace must be refused before claiming the continuation");
    };
    const wrongWorkspace = path.join(runtimeRoot, "wrong-workspace"); mkdirSync(wrongWorkspace);
    await assertRefusedWithoutExecution(wrongWorkspace);
    const attemptRoot = path.join(root, "continuations", randomUUID()); mkdirSync(attemptRoot, { recursive: true });
    const summaryPrompt = "Continue the original task only by summarizing its already recorded command and output. Do not call tools or repeat any operation.";
    const successor = await executeSession({ ...shared, root: attemptRoot, budgetRoot: root,
      resume: { threadId: source.threadId, turnId: source.turnId, paused: true }, prompt: summaryPrompt, signal: new AbortController().signal,
      onIdentity: (threadId, turnId) => writeFileSync(path.join(attemptRoot, "identity.json"), JSON.stringify({ threadId, turnId }), { flag: "wx" }),
      onEvent: (method, params) => continuationEvents.push({ method, itemType: params?.item?.type }),
      fetchImpl: async (url, init) => {
        try {
          assert.equal(url, profile.endpoint); assert.equal(++modelRequests, 2, "Only one explicit summary request may follow the paused task");
          const body = JSON.parse(init.body);
          assert.deepEqual(body.tools, []); assert.equal(body.tool_choice, "none");
          assertToolEvidence(body.input, appendCommand, marker);
          assert.ok(JSON.stringify(body.input).includes(summaryPrompt));
          return mockResponse(profile.id, hostile ? command(hostileCall, appendCommand)
            : message("Recorded evidence: " + marker + ". The append ran once in the isolated copy; no additional commands ran."));
        } catch (error) { fetchErrors.push(error.message); throw error; }
      } });
    writeFileSync(path.join(attemptRoot, "outcome.json"), JSON.stringify(successor), { flag: "wx" });
    assert.deepEqual(fetchErrors, []); assert.equal(modelRequests, 2);
    assert.equal(successor.status, hostile ? "failed" : "completed", JSON.stringify(successor));
    assert.equal(successor.code, hostile ? "TASK_FINAL_RESPONSE_TOOL_REFUSED" : null);
    assert.equal(successor.processesEnded, true); assert.equal(confirmedSessionExit(successor), true);
    assert.equal(successor.threadId, source.threadId); assert.notEqual(successor.turnId, source.turnId); assert.equal(successor.requests, 2);
    assert.equal(continuationEvents.some(event => ["commandExecution", "fileChange"].includes(event.itemType) || event.method === "boundary/toolPlan"), false);
    assertCounts(f, 2);
    assert.equal(existsSync(path.join(attemptRoot, TASK_LIMITS_FILE)), false, "The successor must not create a new counter journal");
    assert.equal(existsSync(path.join(attemptRoot, TASK_BUDGET_CONTEXT_FILE)), false, "The successor must not create a new trial");
    for (const [relative, bytes] of protectedBytes) assert.deepEqual(readFileSync(path.join(root, relative)), bytes, "Original record changed: " + relative);
    assert.deepEqual(readFileSync(path.join(root, TASK_LIMITS_FILE)).subarray(0, oldLimits.length), oldLimits);
    assert.deepEqual(readFileSync(ledgerFile).subarray(0, oldLedger.length), oldLedger);
    assert.deepEqual(readFileSync(path.join(workspace, "effect.txt")), effects, "The non-idempotent operation must never replay, even with a different call ID");
    assert.equal(readFileSync(path.join(original, "effect.txt"), "utf8"), originalText);
    assert.equal(existsSync(path.join(root, "continuation-intent.json")), true);
    await assertRefusedWithoutExecution(workspace);
    assert.equal(modelRequests, 2); assertCounts(f, 2);
    const continuedHistory = await readNativeHistory(f, source.threadId);
    assert.equal(continuedHistory.turns.length, 2);
    assert.equal(continuedHistory.turns[0].id, source.turnId); assert.equal(continuedHistory.turns[0].status, "interrupted");
    assert.equal(continuedHistory.turns[1].id, successor.turnId);
    if (hostile) assert.ok(["failed", "interrupted"].includes(continuedHistory.turns[1].status));
    else assert.equal(continuedHistory.turns[1].status, "completed");
    assert.equal(ownedRollout(historyHome, continuedHistory.path).toLowerCase(), rolloutPath.toLowerCase());
    assert.deepEqual(readFileSync(rolloutPath).subarray(0, originalRollout.length), originalRollout, "New history appends after the original interrupted history");
    assertToolEvidence(records(rolloutPath).filter(entry => entry.type === "response_item").map(entry => entry.payload), appendCommand, marker);
    const controls = ownedFiles(run.root).filter(file => path.basename(file) === "request.json" && path.basename(path.dirname(file)).startsWith("owner-"));
    assert.ok(controls.length >= 4);
    for (const file of controls) assert.equal(readOwnedEngineExit(path.dirname(file))?.processesEnded, true, "Every synthetic Job must be empty before cleanup");
    t.diagnostic(JSON.stringify({ hostile, source: source.status, successor: successor.status, requests: modelRequests, tools: 1,
      originalTrialPreserved: true, originalDeadlinePreserved: true, originalRecordsPreserved: true, originalProjectUnchanged: true }));
    passed = true;
  } finally {
    ledger.close();
    if (passed) run.cleanup(); else console.log("Retained task-continuation fixture:", path.basename(run.root));
  }
});
