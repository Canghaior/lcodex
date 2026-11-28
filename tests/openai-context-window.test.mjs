import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { confirmedSessionExit, executeSession } from "../dist/src/main/engine/session.js";
import { executeHistoryCompaction } from "../dist/src/main/engine/compact-history.js";
import { createTaskBudgetContext, TASK_LIMITS_FILE } from "../dist/src/main/engine/task-budget-context.js";
import { localDay } from "../dist/src/main/storage/pricing.js";
import { providerProfile } from "../dist/src/shared/providers.js";
import { BudgetLedger } from "../dist/validation/budget.js";
import { readOwnedEngineExit } from "../dist/validation/owned-engine.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { TaskLimits } from "../dist/validation/task-limits.js";

// Production session/compaction and the pinned Windows app-server are real.
// The provider, key, usage and USD ledger are synthetic. This checks transport
// and persisted engine configuration, not real model capacity or token counts.
const runtime = path.resolve(".local/releases/win-unpacked/resources/runtimes");
const engine = path.join(runtime, "codex/bin/codex.exe");
const shell = path.join(runtime, "powershell/pwsh.exe");
const node = path.join(runtime, "node/node.exe");
const key = "sk-local-openai-context-" + "synthetic".repeat(4);
const hash = value => createHash("sha256").update(value).digest("hex");
const records = file => readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));

function mockMessage(model, id, text) {
  const part = { type: "output_text", text, annotations: [] };
  const item = { id, type: "message", role: "assistant", status: "completed", content: [part] };
  const response = { id: "mock-" + randomUUID(), object: "response", status: "completed", model, output: [item],
    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, output_tokens_details: { reasoning_tokens: 0 } } };
  const events = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.content_part.added", output_index: 0, item_id: id, content_index: 0, part: { ...part, text: "" } },
    { type: "response.output_text.delta", output_index: 0, item_id: id, content_index: 0, delta: text },
    { type: "response.output_text.done", output_index: 0, item_id: id, content_index: 0, text },
    { type: "response.content_part.done", output_index: 0, item_id: id, content_index: 0, part },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ];
  return new Response(events.map((event, sequence_number) =>
    "event: " + event.type + "\ndata: " + JSON.stringify({ ...event, sequence_number }) + "\n\n").join(""),
  { headers: { "content-type": "text/event-stream" } });
}

function ownedFiles(directory) {
  const result = [];
  for (const name of readdirSync(directory)) {
    const file = path.join(directory, name), info = lstatSync(file);
    assert.equal(info.isSymbolicLink(), false, "Synthetic evidence must not redirect outside this run");
    if (info.isDirectory()) result.push(...ownedFiles(file));
    else { assert.ok(info.isFile()); result.push(file); }
  }
  return result;
}

function inputTexts(input) {
  assert.ok(Array.isArray(input));
  return input.flatMap(item => typeof item.content === "string" ? [item.content]
    : Array.isArray(item.content) ? item.content.flatMap(part => typeof part.text === "string" ? [part.text] : []) : []);
}

test("OpenAI production session and explicit compaction preserve a request above the old 96 KiB cap", { timeout: 180_000 }, async t => {
  const run = createRunDirectory("openai context window"), root = path.join(run.root, randomUUID());
  const workspace = path.join(root, "workspace"), original = path.join(root, "original"), privateDir = path.join(root, "private");
  for (const directory of [root, workspace, original, privateDir]) mkdirSync(directory);
  const rootMarker = ".lcodex-context-root", originalText = "ORIGINAL_SYNTHETIC_PROJECT_UNCHANGED\n";
  writeFileSync(path.join(workspace, rootMarker), "synthetic read-only root\n");
  writeFileSync(path.join(original, "evidence.txt"), originalText);
  const profile = providerProfile("openai"), ledgerFile = path.join(privateDir, "mock-usage.jsonl");
  BudgetLedger.initialize(ledgerFile, { totalMicros: 50_000_000, trialMicros: 20_000_000, requestsPerTrial: 8 }, "personal", "USD");
  const ledger = new BudgetLedger(ledgerFile, "personal", "USD");
  let limits, passed = false;
  try {
      const binding = { taskId: randomUUID(), chatId: randomUUID(), projectId: randomUUID(), projectLockId: hash(randomUUID()),
        provider: "openai", model: profile.id, currency: "USD", ledgerIdentity: ledger.identity() };
      const context = createTaskBudgetContext(root, binding), historyHome = path.join(root, "home");
      const markers = ["BEGIN_", "MIDDLE_", "END_"].map(prefix => prefix + randomUUID());
      const lines = Array.from({ length: 1024 }, (_, index) =>
        "row " + String(index).padStart(4, "0") + " " + "bounded synthetic record ".repeat(5) + "中文🙂 \"quoted\" \\path\n");
      const prompt = "A synthetic transport fixture. Do not use tools. Reply with one short acknowledgement.\n" + markers[0] + "\n" +
        lines.slice(0, 512).join("") + markers[1] + "\n" + lines.slice(512).join("") + markers[2];
      assert.ok(Buffer.byteLength(prompt) > 131_072, "The input itself exceeds both the previous final and raw gateway caps");
      assert.ok(Buffer.byteLength(prompt) < 220_000, "Leave bounded room for production instructions and tool metadata");
      const envelopes = [], events = [], received = [], fetchErrors = [], engineContextWindows = [];

      function capture(url, init, phase) {
        try {
          assert.equal(url, profile.endpoint);
          assert.equal(typeof init.body, "string");
          const bytes = Buffer.from(init.body, "utf8"), body = JSON.parse(init.body);
          received.push({ phase, bytes: bytes.length, sha256: hash(bytes) });
          assert.equal(received.length, phase === "session" ? 1 : 2, "Only the one explicit request in each phase is allowed");
          assert.ok(bytes.length > 98_304, "The actual serialized provider request must exceed the old final cap");
          assert.ok(bytes.length <= 262_144, "The new final byte cap remains enforced");
          assert.equal(body.model, profile.id); assert.equal(body.stream, true); assert.equal(body.store, false);
          const matching = inputTexts(body.input).filter(text => text.includes(markers[0]));
          assert.equal(matching.length, 1, "The original user input must occur exactly once");
          assert.ok(matching[0] === prompt, "The complete long input must arrive unchanged, including its multibyte and escaped characters");
          assert.equal(hash(Buffer.from(matching[0], "utf8")), hash(Buffer.from(prompt, "utf8")));
          const escaped = JSON.stringify(prompt).slice(1, -1);
          assert.equal(init.body.split(escaped).length - 1, 1, "The actual final JSON body preserves the entire original input");
          for (const marker of markers) assert.equal(init.body.split(marker).length - 1, 1, "No unique input marker may be lost or duplicated");
          assert.equal(ledger.summary().pending, 1, "The mocked request still passes production reservation");
          if (phase === "compaction") { assert.deepEqual(body.tools, []); assert.equal(body.tool_choice, "none"); }
          return mockMessage(profile.id, phase + "-reply", phase === "session" ? "The synthetic long input was received. No tools ran."
            : "Synthetic input summary: " + markers.join(", ") + ". No project commands were executed.");
        } catch (error) { fetchErrors.push(error.message); throw error; }
      }

    const source = await executeSession({ provider: "openai", engine, shell, node, root, workspace, privateDir, original, rootMarker,
      readOnlyAssets: [], readOnlyDirectories: [], mode: "read", prompt, testCommand: "", key, ledger, budgetBinding: binding, historyHome,
      signal: new AbortController().signal, priceConfirmedOn: localDay(), onIdentity() {},
      onRequestContext: envelope => envelopes.push(structuredClone(envelope)),
      onEvent: (method, params) => {
        events.push({ method, itemType: params?.item?.type });
        // This field comes from the real engine notification, not mock usage.
        if (method === "thread/tokenUsage/updated" && params?.tokenUsage?.modelContextWindow != null) {
          engineContextWindows.push(params.tokenUsage.modelContextWindow);
        }
      },
      fetchImpl: async (url, init) => capture(url, init, "session") });
    assert.deepEqual(fetchErrors, []);
    assert.equal(source.status, "completed", JSON.stringify(source)); assert.equal(source.code, null);
    assert.equal(source.processesEnded, true); assert.equal(confirmedSessionExit(source), true);
    assert.equal(source.requests, 1); assert.equal(received.length, 1);
    assert.equal(envelopes.length, 1); assert.equal(envelopes[0].serializedBytes, received[0].bytes);
    assert.equal(envelopes[0].maxBytes, 262_144); assert.equal(envelopes[0].blocked, false); assert.equal(envelopes[0].requestOrdinal, 1);
    assert.equal(events.some(event => ["commandExecution", "fileChange", "contextCompaction"].includes(event.itemType)), false);
    assert.equal(events.some(event => event.method === "boundary/toolPlan" || /compaction/i.test(event.method)), false);
    assert.ok(engineContextWindows.length, "The fixed engine must report the effective model window");
    for (const value of engineContextWindows) assert.equal(value, 997_500, "Pinned engine applies its 95% effective-context factor");

    const catalogFile = path.join(historyHome, "models.json"), configFile = path.join(historyHome, "config.toml");
    const catalogBytes = readFileSync(catalogFile), configBytes = readFileSync(configFile);
    const catalog = JSON.parse(catalogBytes.toString("utf8"));
    assert.equal(catalog.models.length, 1); assert.equal(catalog.models[0].slug, profile.id);
    assert.equal(catalog.models[0].context_window, 1_050_000);
    assert.equal(catalog.models[0].max_context_window, 1_050_000);
    assert.deepEqual(configBytes.toString("utf8").split(/\r?\n/).filter(line => line.startsWith("model_auto_compact_token_limit=")),
      ["model_auto_compact_token_limit=850000"]);
    const sourcePaths = ownedFiles(path.join(historyHome, "sessions")).filter(file => path.basename(file).startsWith("rollout-") &&
      records(file)[0]?.payload?.id === source.threadId);
    assert.equal(sourcePaths.length, 1);
    const sourcePath = sourcePaths[0], sourceBytes = readFileSync(sourcePath);
    assert.equal(records(sourcePath).some(record => record.type === "compacted"), false, "The normal large request did not trigger automatic compaction");

    // Explicit manual compaction is a separate, second request in the SAME
    // synthetic trial. It must not rewrite the source configuration or rollout.
    const limitsFile = path.join(root, TASK_LIMITS_FILE), previousLimits = readFileSync(limitsFile), previousLedger = readFileSync(ledgerFile);
    limits = new TaskLimits(limitsFile, Date.now, context.trialId);
    assert.equal(limits.summary().requests, 1);
    const compactRoot = path.join(root, "compactions", randomUUID());
    const compacted = await executeHistoryCompaction({ engine, shell, root: compactRoot, historyHome, sourceWorkspace: workspace,
      sourceThreadId: source.threadId, sourceTurnId: source.turnId, provider: "openai", key, ledger, signal: new AbortController().signal,
      priceConfirmedOn: localDay(), trialId: context.trialId, limits, fetchImpl: async (url, init) => capture(url, init, "compaction") });
    assert.deepEqual(fetchErrors, []); assert.equal(received.length, 2);
    assert.notEqual(compacted.threadId, source.threadId); assert.notEqual(compacted.turnId, source.turnId);
    assert.equal(compacted.proof.sourceThreadId, source.threadId);
    assert.equal(compacted.proof.sourceSha256, hash(sourceBytes)); assert.equal(compacted.proof.compactedRecordCount, 1);
    assert.deepEqual(readFileSync(sourcePath), sourceBytes, "The original rollout stays byte-identical");
    assert.deepEqual(readFileSync(catalogFile), catalogBytes); assert.deepEqual(readFileSync(configFile), configBytes);
    const compactCatalog = JSON.parse(readFileSync(path.join(compactRoot, "compaction-models.json"), "utf8"));
    assert.equal(compactCatalog.models[0].context_window, 1_050_000); assert.equal(compactCatalog.models[0].max_context_window, 1_050_000);
    assert.equal(limits.trial(), context.trialId); assert.equal(limits.window().deadline, context.deadline);
    assert.equal(limits.summary().requests, 2); assert.equal(limits.summary().tools, 0);
    assert.deepEqual(readFileSync(limitsFile).subarray(0, previousLimits.length), previousLimits);
    assert.deepEqual(readFileSync(ledgerFile).subarray(0, previousLedger.length), previousLedger);
    const reservations = records(ledgerFile).filter(entry => entry.type === "reserve");
    assert.equal(reservations.length, 2); assert.ok(reservations.every(entry => entry.trial === context.trialId));
    assert.equal(ledger.summary().requests, 2); assert.equal(ledger.summary().pending, 0); assert.equal(ledger.summary().unknownMicros, 0);
    assert.equal(readFileSync(path.join(original, "evidence.txt"), "utf8"), originalText);
    assert.deepEqual(readdirSync(workspace), [rootMarker]);
    const controls = ownedFiles(root).filter(file => path.basename(file) === "request.json" && path.basename(path.dirname(file)).startsWith("owner-"));
    assert.ok(controls.length >= 3);
    const catalogArgument = "model_catalog_json=" + JSON.stringify(path.join(compactRoot, "compaction-models.json"));
    const compactLaunches = controls.map(file => JSON.parse(readFileSync(file, "utf8")))
      .filter(request => request.arguments.includes(catalogArgument));
    assert.equal(compactLaunches.length, 1, "The compaction-specific catalog must actually be passed to its native owner");
    const args = compactLaunches[0].arguments;
    assert.equal(args[args.indexOf(catalogArgument) - 1], "-c");
    assert.equal(args[args.indexOf("model_auto_compact_token_limit=850000") - 1], "-c");
    for (const file of controls) assert.equal(readOwnedEngineExit(path.dirname(file))?.processesEnded, true,
      "Every synthetic engine must have an empty Job certificate before cleanup");
    t.diagnostic(JSON.stringify({ providerRequests: received, engineContextWindows, catalogContextWindow: 1_050_000,
      autoCompactTokenLimit: 850_000, sourceRolloutUnchanged: true, modelAndUsage: "synthetic" }));
    passed = true;
  } finally {
    limits?.close(); ledger.close();
    if (passed) run.cleanup(); else console.log("Retained OpenAI-context fixture:", path.basename(run.root));
  }
});
