import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { confirmedSessionExit, executeSession } from "../dist/src/main/engine/session.js";
import { executeHistoryCompaction } from "../dist/src/main/engine/compact-history.js";
import { createTaskBudgetContext, readTaskBudgetContext, TASK_LIMITS_FILE } from "../dist/src/main/engine/task-budget-context.js";
import { localDay } from "../dist/src/main/storage/pricing.js";
import { providerProfile } from "../dist/src/shared/providers.js";
import { BudgetLedger, P1_LIMITS } from "../dist/validation/budget.js";
import { PROJECT_MAX_INPUT_BYTES, sendBoundedModel } from "../dist/validation/deepseek-request.js";
import { prepareEngineModelRequest } from "../dist/validation/engine-model-request.js";
import { isolatedEnvironment } from "../dist/validation/isolated-env.js";
import { closeOwnedEngine, spawnOwnedEngine } from "../dist/validation/owned-engine.js";
import { checkResponseWire } from "../dist/validation/readonly-contract.js";
import { JsonLineRpc } from "../dist/validation/rpc.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { TaskLimits } from "../dist/validation/task-limits.js";

// Derived from the read-only native-compaction evidence fixture. All model
// responses and ledgers below are synthetic; app-server, MXC and history are real.
const runtime = path.resolve(".local/releases/win-unpacked/resources/runtimes");
const engine = path.join(runtime, "codex/bin/codex.exe");
const shell = path.join(runtime, "powershell/pwsh.exe");
const node = path.join(runtime, "node/node.exe");
const key = "sk-local-offline-" + "synthetic".repeat(4);
const sourceCallId = "only-source";
const hash = value => createHash("sha256").update(value).digest("hex");
const journal = file => readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
const message = (id, text) => ({ id, type: "message", role: "assistant", status: "completed",
  content: [{ type: "output_text", text, annotations: [] }] });

function stream(model, item) {
  const response = { id: "mock-" + randomUUID(), object: "response", status: "completed", model, output: [item],
    usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70, output_tokens_details: { reasoning_tokens: 0 } } };
  const events = [{ type: "response.created", response: { ...response, status: "in_progress", output: [] } }];
  const part = item.content?.[0];
  events.push({ type: "response.output_item.added", output_index: 0,
    item: part ? { ...item, status: "in_progress", content: [] } : item });
  if (part) events.push(
    { type: "response.content_part.added", output_index: 0, item_id: item.id, content_index: 0, part: { ...part, text: "" } },
    { type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: part.text },
    { type: "response.output_text.done", output_index: 0, item_id: item.id, content_index: 0, text: part.text },
    { type: "response.content_part.done", output_index: 0, item_id: item.id, content_index: 0, part },
  );
  events.push({ type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response });
  return events.map((event, sequence_number) =>
    "event: " + event.type + "\ndata: " + JSON.stringify({ ...event, sequence_number }) + "\n\n").join("");
}

function sourceEvidence(items) {
  assert.ok(Array.isArray(items));
  const calls = items.filter(item => item.type === "function_call" && item.call_id === sourceCallId);
  const outputs = items.filter(item => item.type === "function_call_output" && item.call_id === sourceCallId);
  assert.equal(calls.length, 1); assert.equal(outputs.length, 1);
  assert.equal(typeof outputs[0].output, "string");
  const markers = outputs[0].output.match(/SOLE_TOOL_EVIDENCE_[a-f0-9-]{36}/g) ?? [];
  assert.equal(markers.length, 1);
  return markers[0];
}

function ownedRollout(home, candidate) {
  assert.equal(typeof home, "string"); assert.equal(typeof candidate, "string");
  assert.ok(path.isAbsolute(home) && path.isAbsolute(candidate));
  const ordinary = value => {
    // Native realpath accepts the engine's extended Windows paths. Compare
    // both spellings as local drive paths without accepting UNC/device roots.
    if (process.platform === "win32" && value.startsWith("\\\\?\\")) {
      value = value.slice(4);
    }
    if (process.platform === "win32") assert.match(value, /^[a-z]:[\\/]/i, "Only a local drive path belongs to this fixture");
    return path.resolve(value);
  };
  const same = (left, right) => process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  const expectedHome = ordinary(home), expected = ordinary(candidate);
  const resolvedHome = ordinary(realpathSync.native(home)), resolved = ordinary(realpathSync.native(candidate));
  assert.ok(same(resolvedHome, expectedHome), "Synthetic history home cannot redirect through a link");
  const relative = path.relative(resolvedHome, resolved);
  assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
  assert.ok(same(resolved, expected), "Synthetic history cannot redirect through a link");
  const stat = lstatSync(resolved);
  assert.ok(stat.isFile()); assert.equal(stat.nlink, 1); assert.ok(stat.size < 2 * 1024 * 1024);
  return resolved;
}

function ownedFiles(directory) {
  const result = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name), stat = lstatSync(child);
    assert.equal(stat.isSymbolicLink(), false, "Fixture traversal stays inside its owned directory");
    if (stat.isDirectory()) result.push(...ownedFiles(child)); else if (stat.isFile()) result.push(child);
    assert.ok(result.length < 4096);
  }
  return result;
}

function verifyStableState(f, requests) {
  const state = f.limits.summary();
  assert.equal(state.requests, requests); assert.equal(state.tools, 1);
  assert.equal(state.pending, 0); assert.equal(state.queued, 0);
  assert.deepEqual(f.limits.window(), { startedAt: f.context.startedAt, deadline: f.context.deadline });
  assert.deepEqual(readTaskBudgetContext(f.root, f.binding), f.context);
  assert.equal(f.limits.trial(), f.context.trialId);
  assert.equal(f.ledger.identity(), f.binding.ledgerIdentity);
  assert.equal(f.ledger.amountUncapped(), false);
  assert.deepEqual(f.ledger.limits(), P1_LIMITS);
  const reservations = journal(f.ledgerFile).filter(entry => entry.type === "reserve");
  assert.equal(reservations.length, requests);
  assert.ok(reservations.every(entry => entry.trial === f.context.trialId));
  assert.equal(readFileSync(path.join(f.workspace, "evidence.txt"), "utf8"), f.marker + "\n");
  assert.equal(readFileSync(path.join(f.original, "evidence.txt"), "utf8"), "ORIGINAL_UNCHANGED\n");
  if (f.sourcePath) assert.deepEqual(readFileSync(f.sourcePath), f.sourceBytes, "The source rollout is never rewritten or appended");
}

function reopenBudget(f) {
  f.limits.close(); f.ledger.close();
  f.ledger = new BudgetLedger(f.ledgerFile, "personal", f.profile.currency);
  f.limits = new TaskLimits(f.limitsFile, Date.now, f.context.trialId);
}

function finishFixture(f, passed) {
  f.limits?.close(); f.ledger.close();
  if (passed) {
    const controls = ownedFiles(f.root).filter(file => path.basename(file) === "request.json" &&
      path.basename(path.dirname(file)).startsWith("owner-"));
    assert.ok(controls.length >= 2);
    for (const control of controls) {
      const report = JSON.parse(readFileSync(path.join(path.dirname(control), "result.json"), "utf8"));
      assert.equal(report.processesEnded, true, "Every spawned owner needs an exit certificate before cleanup");
    }
    f.run.cleanup();
  } else console.log("Retained history-compaction fixture:", path.basename(f.run.root));
}

async function createSource(provider) {
  const run = createRunDirectory("history compaction"), root = path.join(run.root, randomUUID());
  const workspace = path.join(root, "workspace"), original = path.join(root, "original"), privateDir = path.join(root, "private");
  for (const directory of [root, workspace, original, privateDir]) mkdirSync(directory);
  const profile = providerProfile(provider), marker = "SOLE_TOOL_EVIDENCE_" + randomUUID();
  writeFileSync(path.join(workspace, ".lcodex-root"), "read-only fixture");
  writeFileSync(path.join(workspace, "evidence.txt"), marker + "\n");
  writeFileSync(path.join(original, "evidence.txt"), "ORIGINAL_UNCHANGED\n");
  const ledgerFile = path.join(privateDir, "mock-usage.jsonl");
  BudgetLedger.initialize(ledgerFile, P1_LIMITS, "personal", profile.currency);
  const ledger = new BudgetLedger(ledgerFile, "personal", profile.currency);
  const binding = { taskId: randomUUID(), chatId: randomUUID(), projectId: randomUUID(), projectLockId: hash(randomUUID()),
    provider, model: profile.id, currency: profile.currency, ledgerIdentity: ledger.identity() };
  const context = createTaskBudgetContext(root, binding);
  const f = { run, root, workspace, original, privateDir, profile, marker, provider, ledger, ledgerFile, binding, context,
    historyHome: path.join(root, "home"), limitsFile: path.join(root, TASK_LIMITS_FILE), modelCalls: 0, fetchErrors: [] };
  const events = [];
  try {
    f.source = await executeSession({ provider, engine, shell, node, root, workspace, privateDir, original, rootMarker: ".lcodex-root",
      readOnlyAssets: [], readOnlyDirectories: [], mode: "read", prompt: "Read the local evidence.txt file exactly once, then confirm completion without quoting its content.",
      testCommand: "", key, ledger, budgetBinding: binding, historyHome: f.historyHome, signal: new AbortController().signal,
      priceConfirmedOn: localDay(), onIdentity() {}, onEvent: (method, params) => events.push({ method, params }),
      fetchImpl: async (url, init) => {
        try {
          assert.equal(url, profile.endpoint);
          const body = JSON.parse(init.body), ordinal = ++f.modelCalls;
          assert.ok(ordinal <= 2); assert.equal(body.model, profile.id);
          if (ordinal === 1) assert.equal(JSON.stringify(body).includes(marker), false);
          else {
            assert.equal(sourceEvidence(body.input), marker);
            assert.ok(body.input.filter(item => item.type !== "function_call_output").every(item => !JSON.stringify(item).includes(marker)));
          }
          const item = ordinal === 1 ? { id: "tool-step", type: "function_call", name: "exec_command", call_id: sourceCallId, status: "completed",
            arguments: JSON.stringify({ cmd: "Get-Content -LiteralPath './evidence.txt' -Raw" }) }
            : message("initial-completion", "The evidence-reading probe finished.");
          return new Response(stream(profile.id, item), { headers: { "content-type": "text/event-stream" } });
        } catch (error) { f.fetchErrors.push(error.message); throw error; }
      },
    });
    assert.deepEqual(f.fetchErrors, []); assert.equal(f.source.status, "completed", JSON.stringify(f.source));
    assert.equal(f.source.processesEnded, true); assert.equal(confirmedSessionExit(f.source), true);
    assert.equal(f.modelCalls, 2); assert.equal(ledger.summary().pending, 0);
    assert.equal(events.filter(event => event.method === "item/completed" && event.params?.item?.type === "commandExecution").length, 1);
    f.limits = new TaskLimits(f.limitsFile, Date.now, context.trialId);
    verifyStableState(f, 2);
    await withHistory(f, async ({ rpc }) => {
      const read = await rpc.request("thread/read", { threadId: f.source.threadId, includeTurns: true });
      assert.equal(read.thread.id, f.source.threadId); assert.equal(read.thread.turns.at(-1).id, f.source.turnId);
      assert.equal(read.thread.turns.at(-1).status, "completed");
      f.sourcePath = ownedRollout(f.historyHome, read.thread.path);
    });
    f.sourceBytes = readFileSync(f.sourcePath);
    const sourceItems = journal(f.sourcePath).filter(entry => entry.type === "response_item").map(entry => entry.payload);
    assert.equal(sourceEvidence(sourceItems), marker);
    assert.ok(sourceItems.filter(item => item.type === "message").every(item => !JSON.stringify(item).includes(marker)));
    f.oldLedgerBytes = readFileSync(ledgerFile); f.oldLimitsBytes = readFileSync(f.limitsFile);
    return f;
  } catch (error) { finishFixture(f, false); throw error; }
}

// Every new process reads the real private home. Model delivery remains closed
// until the test explicitly begins its continuation turn.
async function withHistory(f, work, continuationFetch) {
  const token = randomUUID(), notifications = [], errors = [];
  let allowModel = false, requests = 0, replay = 0, toolEvents = 0;
  const gate = createServer(async (request, response) => {
    try {
      requests++;
      assert.equal(allowModel, true, "History-only resume/read must not request a model");
      assert.equal(request.headers.authorization, "Bearer " + token); assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/responses"); assert.equal(requests, 1);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      assert.ok(Buffer.concat(chunks).length < 131_072);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(body.model, f.profile.id);
      f.limits.request();
      const prepared = prepareEngineModelRequest(body, [], { provider: f.provider });
      const result = await sendBoundedModel(f.ledger, f.context.trialId, key, prepared, continuationFetch,
        undefined, PROJECT_MAX_INPUT_BYTES, f.provider);
      assert.equal(result.terminalType, "response.completed");
      checkResponseWire(result.wire, result.response);
      response.writeHead(200, { "content-type": "text/event-stream" }); response.end(result.wire);
    } catch (error) {
      errors.push(error.message);
      if (response.headersSent) response.destroy(); else response.writeHead(400).end();
    }
  });
  await new Promise((resolve, reject) => { gate.once("error", reject); gate.listen(0, "127.0.0.1", resolve); });
  const address = "http://127.0.0.1:" + gate.address().port + "/v1";
  let owner, closed, rpc;
  try {
    owner = spawnOwnedEngine({ engine, shell, root: f.root, cwd: f.workspace,
      env: { ...isolatedEnvironment(f.root, process.env), CODEX_HOME: f.historyHome, LCODEX_WORKFLOW_TOKEN: token },
      args: ["app-server", "--listen", "stdio://", "--strict-config",
        "-c", "model_providers.workflow.base_url=" + JSON.stringify(address),
        "-c", 'model_providers.workflow.capabilities.remote_compaction="unsupported"'] });
    closed = new Promise(resolve => owner.child.once("close", resolve));
    owner.child.stderr.resume();
    let complete;
    rpc = new JsonLineRpc(owner.child.stdout, owner.child.stdin, 15_000, 1_048_576, (method, params) => {
      notifications.push({ method, params });
      if (!allowModel && ["turn/started", "item/started", "item/commandExecution/outputDelta"].includes(method)) replay++;
      if (["item/started", "item/completed"].includes(method) && ["commandExecution", "fileChange"].includes(params?.item?.type)) toolEvents++;
      if (method === "turn/completed") complete?.(params);
    }, true);
    owner.child.once("error", () => rpc.abort(new Error("TEST_HISTORY_START_FAILED")));
    await rpc.request("initialize", { clientInfo: { name: "lcodex_compaction_regression", version: "1.0.0" } });
    rpc.notify("initialized", {});
    const noReplay = () => { assert.equal(requests, 0); assert.equal(replay, 0); assert.equal(toolEvents, 0); assert.deepEqual(errors, []); };
    const continueTurn = async (threadId, prompt) => {
      noReplay(); assert.equal(typeof continuationFetch, "function"); allowModel = true;
      let timer;
      const terminal = new Promise((resolve, reject) => {
        complete = resolve; timer = setTimeout(() => reject(new Error("TEST_CONTINUATION_TIMEOUT")), 30_000);
      });
      try {
        const [started, ended] = await Promise.all([
          rpc.request("turn/start", { threadId, input: [{ type: "text", text: prompt, text_elements: [] }] }), terminal,
        ]);
        assert.equal(ended.threadId, threadId); assert.equal(ended.turn.id, started.turn.id);
        assert.equal(ended.turn.status, "completed");
        return ended.turn;
      } finally { clearTimeout(timer); complete = undefined; }
    };
    const result = await work({ rpc, noReplay, continueTurn, notifications });
    assert.deepEqual(errors, []); assert.equal(replay, 0); assert.equal(toolEvents, 0);
    assert.equal(requests, continuationFetch ? 1 : 0); assert.equal(rpc.deniedServerRequests, 0);
    return result;
  } finally {
    try {
      rpc?.abort(new Error("TEST_HISTORY_FINISHED")); owner?.child.stdin.end();
      if (owner && closed) {
        const stopped = await closeOwnedEngine(owner, closed);
        assert.equal(stopped.report?.processesEnded, true, "Only a confirmed empty Job permits fixture cleanup");
      }
    } finally {
      gate.closeAllConnections(); await new Promise(resolve => gate.close(resolve));
    }
  }
}

function compactOptions(f, signal, fetchImpl) {
  return { engine, shell, root: f.root, historyHome: f.historyHome, sourceWorkspace: f.workspace, sourceThreadId: f.source.threadId, sourceTurnId: f.source.turnId,
    provider: f.provider, key, ledger: f.ledger, signal, fetchImpl, priceConfirmedOn: localDay(), trialId: f.context.trialId, limits: f.limits };
}

function verifyProof(f, compacted) {
  const proof = compacted.proof;
  assert.ok(proof && typeof proof === "object" && !Array.isArray(proof));
  assert.equal(proof.version, 1);
  assert.equal(proof.sourceThreadId, f.source.threadId);
  assert.equal(proof.sourceRelativePath, path.relative(f.historyHome, f.sourcePath).split(path.sep).join("/"));
  assert.equal(proof.sourceSha256, hash(f.sourceBytes));
  assert.equal(proof.forkThreadId, compacted.threadId); assert.equal(proof.compactTurnId, compacted.turnId);
  const forkPath = ownedRollout(f.historyHome, path.resolve(f.historyHome, proof.forkRelativePath));
  assert.equal(proof.forkRelativePath, path.relative(f.historyHome, forkPath).split(path.sep).join("/"));
  assert.notEqual(forkPath.toLowerCase(), f.sourcePath.toLowerCase());
  const bytes = readFileSync(forkPath); assert.equal(proof.forkSha256, hash(bytes)); assert.equal(bytes.at(-1), 10);
  const raw = bytes.toString("utf8").split("\n").slice(0, -1), records = raw.map(line => JSON.parse(line));
  const compactIndices = records.flatMap((record, index) => record.type === "compacted" ? [index] : []);
  assert.equal(compactIndices.length, 1); assert.equal(proof.compactedRecordCount, compactIndices.length);
  assert.equal(proof.compactedRecordSha256, hash(compactIndices.map(index => raw[index] + "\n").join("")));
  assert.equal(proof.replacementItemCount, records[compactIndices[0]].payload.replacement_history.length);
  const starts = records.flatMap((record, index) => record.type === "event_msg" && record.payload.type === "task_started" &&
    record.payload.turn_id === compacted.turnId ? [index + 1] : []);
  const ends = records.flatMap((record, index) => record.type === "event_msg" && record.payload.type === "task_complete" &&
    record.payload.turn_id === compacted.turnId ? [index + 1] : []);
  assert.deepEqual(starts, [proof.startedLine]); assert.deepEqual(ends, [proof.completedLine]);
  assert.ok(proof.startedLine < compactIndices[0] + 1 && compactIndices[0] + 1 < proof.completedLine);
  assert.equal(JSON.stringify(proof).includes(f.marker), false, "Proof contains hashes and metadata, not raw tool text");
  return forkPath;
}

for (const provider of ["deepseek", "openai"]) {
  test(provider + ": forked compaction preserves source history and resumes tool evidence in the original capped trial", { timeout: 180_000 }, async () => {
    const f = await createSource(provider);
    let passed = false;
    const summaryNonce = "SUMMARY_ONLY_" + randomUUID();
    try {
      const compacted = await executeHistoryCompaction(compactOptions(f, new AbortController().signal, async (url, init) => {
        try {
          assert.equal(url, f.profile.endpoint); assert.equal(++f.modelCalls, 3);
          const body = JSON.parse(init.body);
          assert.equal(body.model, f.profile.id); assert.deepEqual(body.tools, []); assert.equal(body.tool_choice, "none");
          assert.equal(f.ledger.summary().pending, 1); assert.equal(f.limits.summary().requests, 3);
          const observed = sourceEvidence(body.input);
          assert.equal(observed, f.marker); assert.equal(JSON.stringify(body).includes(summaryNonce), false);
          return new Response(stream(f.profile.id, message("compaction-summary",
            "Observed tool evidence: " + observed + ". Summary checkpoint: " + summaryNonce + ".")),
          { headers: { "content-type": "text/event-stream" } });
        } catch (error) { f.fetchErrors.push(error.message); throw error; }
      }));
      assert.deepEqual(f.fetchErrors, []);
      assert.equal(typeof compacted.threadId, "string"); assert.notEqual(compacted.threadId, f.source.threadId);
      assert.equal(typeof compacted.turnId, "string"); assert.notEqual(compacted.turnId, f.source.turnId);
      const provedForkPath = verifyProof(f, compacted);
      verifyStableState(f, 3); assert.equal(f.ledger.summary().pending, 0);
      assert.deepEqual(readFileSync(f.ledgerFile).subarray(0, f.oldLedgerBytes.length), f.oldLedgerBytes);
      assert.deepEqual(readFileSync(f.limitsFile).subarray(0, f.oldLimitsBytes.length), f.oldLimitsBytes);
      reopenBudget(f); verifyStableState(f, 3);
      await withHistory(f, async ({ rpc, noReplay, continueTurn }) => {
        const resumed = await rpc.request("thread/resume", { threadId: compacted.threadId });
        assert.equal(resumed.thread.id, compacted.threadId); assert.equal(resumed.thread.forkedFromId, f.source.threadId);
        assert.equal(path.resolve(resumed.thread.cwd).toLowerCase(), f.workspace.toLowerCase(), "Fork keeps the source project working directory");
        const read = await rpc.request("thread/read", { threadId: compacted.threadId, includeTurns: true });
        noReplay(); assert.equal(f.modelCalls, 3); verifyStableState(f, 3);
        const last = read.thread.turns.at(-1);
        assert.equal(last.id, compacted.turnId); assert.equal(last.status, "completed");
        assert.ok(last.items.some(item => item.type === "contextCompaction"));
        const forkPath = ownedRollout(f.historyHome, read.thread.path);
        assert.equal(forkPath, provedForkPath);
        assert.notEqual(forkPath.toLowerCase(), f.sourcePath.toLowerCase());
        const records = journal(forkPath), checkpoints = records.filter(entry => entry.type === "compacted");
        assert.equal(checkpoints.length, 1);
        // The fixed engine can use inherited tool history for compaction
        // without duplicating that raw pair in the fork's physical rollout.
        // The source must retain the exact evidence and remain byte-identical.
        assert.deepEqual(readFileSync(f.sourcePath), f.sourceBytes);
        assert.equal(sourceEvidence(journal(f.sourcePath).filter(entry => entry.type === "response_item").map(entry => entry.payload)), f.marker,
          "The unchanged source keeps its actual tool evidence");
        const checkpoint = checkpoints[0].payload;
        assert.ok(checkpoint.message.includes(f.marker)); assert.ok(checkpoint.message.includes(summaryNonce));
        assert.ok(Array.isArray(checkpoint.replacement_history));
        assert.ok(JSON.stringify(checkpoint.replacement_history).includes(f.marker));
        assert.ok(JSON.stringify(checkpoint.replacement_history).includes(summaryNonce));
        assert.equal(checkpoint.replacement_history.some(item => ["function_call", "function_call_output"].includes(item.type) && item.call_id === sourceCallId), false);
        const turn = await continueTurn(compacted.threadId, "Return only the exact reference previously read from evidence.txt. Do not use tools or read files again.");
        assert.notEqual(turn.id, compacted.turnId);
        assert.ok(turn.items.some(item => item.type === "agentMessage" && item.text.trim() === f.marker));
      }, async (url, init) => {
        try {
          assert.equal(url, f.profile.endpoint); assert.equal(++f.modelCalls, 4);
          const body = JSON.parse(init.body);
          assert.deepEqual(body.tools, []); assert.equal(body.tool_choice, "none");
          assert.ok(JSON.stringify(body.input).includes(f.marker)); assert.ok(JSON.stringify(body.input).includes(summaryNonce));
          assert.equal(body.input.some(item => ["function_call", "function_call_output"].includes(item.type) && item.call_id === sourceCallId), false);
          return new Response(stream(f.profile.id, message("continued-reference", f.marker)), { headers: { "content-type": "text/event-stream" } });
        } catch (error) { f.fetchErrors.push(error.message); throw error; }
      });
      assert.deepEqual(f.fetchErrors, []); assert.equal(f.modelCalls, 4);
      verifyStableState(f, 4); assert.equal(f.ledger.summary().pending, 0);
      assert.equal(f.ledger.summary().estimatedMicros, 4 * (50 * f.profile.inputMicrosPerToken + 20 * f.profile.outputMicrosPerToken));
      reopenBudget(f); verifyStableState(f, 4);
      passed = true;
    } finally { finishFixture(f, passed); }
  });
}

test("OpenAI: cancelling the reserved compaction leaves pending usage and never publishes a fork alias", { timeout: 180_000 }, async () => {
  const f = await createSource("openai"), abort = new AbortController();
  const prior = f.ledger.summary(), initialFiles = new Set(ownedFiles(f.historyHome).filter(file => path.basename(file).startsWith("rollout-")));
  let entered, deadline, outcome, passed = false;
  const fetched = new Promise(resolve => { entered = resolve; });
  try {
    const pending = executeHistoryCompaction(compactOptions(f, abort.signal, async (url, init) => {
      try {
        assert.equal(url, f.profile.endpoint); assert.equal(++f.modelCalls, 3);
        assert.equal(sourceEvidence(JSON.parse(init.body).input), f.marker);
        assert.equal(f.ledger.summary().pending, 1); assert.equal(f.limits.summary().requests, 3);
        assert.ok(init.signal); entered();
        return await new Promise((_, reject) => {
          const interrupted = () => reject(new Error("synthetic compaction cancellation"));
          if (init.signal.aborted) interrupted(); else init.signal.addEventListener("abort", interrupted, { once: true });
        });
      } catch (error) { if (!abort.signal.aborted) f.fetchErrors.push(error.message); throw error; }
    })).then(value => { outcome = { value }; }, error => { outcome = { error }; });
    try {
      await Promise.race([fetched, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error("TEST_COMPACTION_FETCH_NOT_ENTERED")), 30_000);
      })]);
    } finally { clearTimeout(deadline); abort.abort(); await pending; }
    assert.deepEqual(f.fetchErrors, []);
    assert.ok(outcome?.error instanceof Error, "Cancellation cannot return a successful fork identity or proof");
    assert.equal(outcome.value, undefined); assert.equal(outcome.error.message, "TASK_USER_STOP");
    assert.equal(f.modelCalls, 3); verifyStableState(f, 3);
    assert.equal(f.ledger.summary().pending, 1);
    assert.equal(f.ledger.summary().estimatedMicros, prior.estimatedMicros);
    assert.equal(f.ledger.pendingRequests().length, 1);
    const pendingReservation = f.ledger.pendingRequests()[0];
    assert.equal(f.ledger.summary().committedMicros, prior.committedMicros + pendingReservation.maxMicros);
    assert.deepEqual(readFileSync(f.ledgerFile).subarray(0, f.oldLedgerBytes.length), f.oldLedgerBytes);
    const newRollouts = ownedFiles(f.historyHome).filter(file => path.basename(file).startsWith("rollout-") && !initialFiles.has(file));
    assert.ok(newRollouts.length <= 1);
    for (const file of newRollouts) assert.equal(journal(ownedRollout(f.historyHome, file)).some(entry => entry.type === "compacted"), false);
    reopenBudget(f); verifyStableState(f, 3);
    assert.deepEqual(f.ledger.pendingRequests(), [pendingReservation]);
    assert.throws(() => f.ledger.reserve(f.context.trialId, 1), /BUDGET_PENDING_RECONCILIATION/);
    assert.equal(f.modelCalls, 3);
    await withHistory(f, async ({ rpc, noReplay }) => {
      const read = await rpc.request("thread/read", { threadId: f.source.threadId, includeTurns: true });
      assert.equal(read.thread.turns.at(-1).id, f.source.turnId); assert.equal(read.thread.turns.at(-1).status, "completed"); noReplay();
    });
    verifyStableState(f, 3); passed = true;
  } finally { abort.abort(); finishFixture(f, passed); }
});
