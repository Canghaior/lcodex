import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { executeSession, confirmedSessionExit } from "../dist/src/main/engine/session.js";
import { WorkEvidence } from "../dist/src/main/engine/work-evidence.js";
import { createTaskBudgetContext } from "../dist/src/main/engine/task-budget-context.js";
import { localDay } from "../dist/src/main/storage/pricing.js";
import { PROFILES } from "../dist/src/shared/execution.js";
import { BudgetLedger } from "../dist/validation/budget.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { DESKTOP_MODEL } from "../dist/validation/deepseek-model.js";
import { responseFor } from "./plan-c-fixtures.mjs";

const command = (id, cmd) => ({ type: "function_call", name: "exec_command", status: "completed",
  id: "item-" + id, call_id: "call-" + id, arguments: JSON.stringify({ cmd }) });
const answer = { id: "answer", type: "message", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "Evidence recorded.", annotations: [] }] };

async function truncated(n, reason) {
  const response = responseFor(command(n, "Add-Content result.txt DISCARDED"), n, true);
  const wire = (await response.text()).replace('"status":"incomplete"',
    '"status":"incomplete","incomplete_details":' + JSON.stringify({ reason }));
  return new Response(wire, { headers: response.headers });
}

for (const scenario of ["recover", "twice", "filter", "unknown", "cycle", "diagnostics", "budget", "stop"]) {
  test("real engine, mock model, continuity " + scenario, { timeout: 120000 }, async () => {
    const run = createRunDirectory("continuity fixture");
    const root = path.join(run.root, randomUUID());
    mkdirSync(root);
    const workspace = path.join(root, "copy"), original = path.join(root, "original"), privateDir = path.join(root, "private");
    for (const dir of [workspace, original, privateDir]) mkdirSync(dir);
    for (const dir of [workspace, original]) writeFileSync(path.join(dir, "result.txt"), "BASE\n");
    writeFileSync(path.join(workspace, ".lcodex-root"), "");
    const runtime = path.resolve(".local/releases/win-unpacked/resources/runtimes");
    const file = path.join(privateDir, "mock.jsonl");
    BudgetLedger.initialize(file, undefined, "personal");
    const ledger = new BudgetLedger(file, "personal");
    const binding = { taskId: randomUUID(), chatId: randomUUID(), projectId: randomUUID(), projectLockId: "a".repeat(64),
      provider: "deepseek", model: DESKTOP_MODEL.id, currency: "CNY", ledgerIdentity: ledger.identity() };
    const policy = PROFILES.standard, budget = createTaskBudgetContext(root, binding, Date.now(), policy);
    ledger.bindProfile(budget.trialId, policy.requests);
    const events = [], bodies = [], ordinals = [];
    const testCommand = scenario === "diagnostics" ? "exit 1" : "";
    const cycling = scenario === "cycle" || scenario === "diagnostics";
    const abort = new AbortController();
    let ended = false;
    try {
      const result = await executeSession({
        engine: path.join(runtime, "codex/bin/codex.exe"), shell: path.join(runtime, "powershell/pwsh.exe"),
        node: path.join(runtime, "node/node.exe"), root, workspace, original, privateDir, policy, budgetBinding: binding,
        ledger, rootMarker: ".lcodex-root", mode: "write", projectFiles: ["result.txt"], readOnlyAssets: [], readOnlyDirectories: [],
        prompt: "Append once and inspect.", testCommand, workEvidence: new WorkEvidence(testCommand, async () => "unused"),
        signal: abort.signal, key: "sk-synthetic-continuity-fixture", priceConfirmedOn: localDay(),
        onIdentity: () => {}, onEvent: method => {
          events.push(method);
          if (method === "boundary/retryTruncation") {
            if (scenario === "budget") {
              // Leave less than the Flash output reservation under the minimum cap.
              const prior = ledger.reserve(budget.trialId,190_000);
              ledger.settle(prior,190_000);
              ledger.configure({ ...ledger.limits(), trialMicros: 250000 });
            }
            if (scenario === "stop") abort.abort();
          }
        }, onRequestContext: info => ordinals.push(info.requestOrdinal),
        fetchImpl: async (_url, init) => {
          const n = bodies.push(JSON.parse(init.body));
          if (cycling) return responseFor(n > 6 ? answer : command(n, n % 2 ? "Get-Content result.txt" : testCommand || "Get-Content -Raw result.txt"), n);
          if (n === 1) return responseFor(command(n, "Add-Content result.txt ONCE"), n);
          if (scenario === "unknown") throw new TypeError("synthetic disconnect");
          if (n === 2 || scenario === "twice") return truncated(n, scenario === "filter" ? "content_filter" : "max_output_tokens");
          return responseFor(n === 3 ? command(n, "Get-Content result.txt") : answer, n);
        },
      });
      ended = result.processesEnded;
      const count = { recover: 4, twice: 3, filter: 2, unknown: 2, cycle: 7, diagnostics: 7, budget: 2, stop: 2 }[scenario];
      const preflights = count + Number(scenario === "budget");
      assert.equal(bodies.length, count, JSON.stringify(result));
      assert.equal(result.requests, preflights);
      assert.equal(ledger.summary().requests, count + Number(scenario === "budget"));
      assert.equal(ledger.summary().pending, Number(scenario === "unknown"));
      assert.deepEqual(ordinals, Array.from({ length: preflights }, (_, i) => i + 1));
      assert.equal(events.filter(m => m === "boundary/retryTruncation").length, Number(["recover", "twice", "budget", "stop"].includes(scenario)));
      assert.equal(readFileSync(path.join(original, "result.txt"), "utf8"), "BASE\n");
      assert.equal(readFileSync(path.join(workspace, "result.txt"), "utf8").replaceAll("\r", ""), cycling ? "BASE\n" : "BASE\nONCE\n");
      if (scenario === "recover" || cycling) {
        assert.equal(result.status, "completed", JSON.stringify(result));
        assert.ok(confirmedSessionExit(result));
        if (scenario === "recover") {
          assert.match(JSON.stringify(bodies[2]), /previous generation reached/);
          assert.doesNotMatch(JSON.stringify(bodies[2]), /DISCARDED/);
          assert.equal(bodies[3].input.filter(item => item.type === "function_call_output").length, 2);
        } else {
          assert.match(JSON.stringify(bodies[4]), /repeated a sequence/);
          if (testCommand) assert.match(JSON.stringify(bodies[4]), /reads and failed checks/);
          assert.equal(bodies[6].tools.length, 0);
          assert.match(JSON.stringify(bodies[6]), /made no progress/);
        }
      } else {
        const errors = { unknown: "API_REQUEST_FAILED_USAGE_UNKNOWN", budget: "BUDGET_TRIAL_LIMIT", stop: "TASK_USER_STOP" };
        assert.equal(result.code, errors[scenario] ?? "API_RESPONSE_INCOMPLETE");
        assert.notEqual(result.status, "completed");
      }
      assert.ok(ended);
    } finally { ledger.close(); if (ended) run.cleanup(); }
  });
}
