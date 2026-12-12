import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { confirmedSessionExit, executeSession } from "../dist/src/main/engine/session.js";
import { localDay } from "../dist/src/main/storage/pricing.js";
import { BudgetLedger } from "../dist/validation/budget.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { DESKTOP_MODEL } from "../dist/validation/deepseek-model.js";
import { randomUUID } from "node:crypto";
import { PROFILES } from "../dist/src/shared/execution.js";
import { createTaskBudgetContext } from "../dist/src/main/engine/task-budget-context.js";

function responseFor(item, n, incomplete = false) {
  const reasoning = { id: `reason-${n}`, type: "reasoning", status: "completed", summary: [], encrypted_content: null,
    content: [{ type: "reasoning_text", text: `Synthetic reasoning ${n}, preserve for next request.` }] };
  const response = { id: `limit-response-${n}`, object: "response", status: incomplete ? "incomplete" : "completed", model: DESKTOP_MODEL.id,
    output: [reasoning, ...(Array.isArray(item) ? item : [item])], usage: { input_tokens: 50, output_tokens: 100, total_tokens: 150, output_tokens_details: { reasoning_tokens: 10 } } };
  const events = [{ type: "response.created", response: { ...response, output: [], status: "in_progress" } }];
  for (const [output_index, current] of response.output.entries()) {
    const textItem = ["message", "reasoning"].includes(current.type);
    events.push({ type: "response.output_item.added", output_index, item: textItem ? { ...current, content: [], status: "in_progress" } : current });
    if (textItem) {
      const part = current.content[0], prefix = current.type === "reasoning" ? "response.reasoning_text" : "response.output_text";
      events.push(
        { type: "response.content_part.added", item_id: current.id, output_index, content_index: 0, part: { ...part, text: "" } },
        { type: prefix + ".delta", item_id: current.id, output_index, content_index: 0, delta: part.text },
        { type: prefix + ".done", item_id: current.id, output_index, content_index: 0, text: part.text },
        { type: "response.content_part.done", item_id: current.id, output_index, content_index: 0, part },
      );
    }
    events.push({ type: "response.output_item.done", output_index, item: current });
  }
  events.push({ type: incomplete ? "response.incomplete" : "response.completed", response });
  return new Response(events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
}

import { pythonRuntime } from "../dist/src/main/projects/language.js";
for (const python of [false,true])
test(python ? "pinned Python executes in empty isolated copy" : "standard accepts a seventh-request patch, verifies on eight, summarizes on nine", {timeout:120000,skip:python && !pythonRuntime()}, async () => {
  const run = createRunDirectory("profile engine");
  const root = path.join(run.root, randomUUID()); mkdirSync(root);
  const workspace = path.join(root, "workspace"), original = path.join(root, "original"), privateDir = path.join(root, "private");
  for (const dir of [workspace, original, privateDir]) mkdirSync(dir);
  writeFileSync(path.join(workspace, ".lcodex-root"), ""); if (!python) writeFileSync(path.join(workspace, "source.txt"), "READ_EVIDENCE");
  writeFileSync(path.join(original, "source.txt"), "ORIGINAL");
  const runtimes = path.resolve(".local/releases/win-unpacked/resources/runtimes");
  const ledgerFile = path.join(privateDir, "mock-budget.jsonl"); BudgetLedger.initialize(ledgerFile, undefined, "personal");
  const ledger = new BudgetLedger(ledgerFile, "personal"), events = [], requests = [];
  const testCommand = python ? `python.exe -I -B -S -X utf8 -c "import pathlib, tkinter; print('PY_OK'); assert pathlib.Path('changed.txt').exists(); print('VERIFIED')"; exit $LASTEXITCODE` : "if (Test-Path -LiteralPath './changed.txt') { Write-Output 'VERIFIED'; exit 0 } else { exit 1 }";
  const binding = { taskId: randomUUID(), chatId: randomUUID(), projectId: randomUUID(),
    projectLockId:"a".repeat(64), provider:"deepseek", model:DESKTOP_MODEL.id, currency:"CNY", ledgerIdentity:ledger.identity() };
  const budget = createTaskBudgetContext(root,binding,Date.now(),PROFILES.standard);
  ledger.bindProfile(budget.trialId, PROFILES.standard.requests);
  let clean = false;
  try {
    const result = await executeSession({ engine: path.join(runtimes, "codex/bin/codex.exe"), shell: path.join(runtimes, "powershell/pwsh.exe"),
      node: path.join(runtimes, "node/node.exe"), root, policy: PROFILES.standard, budgetBinding: binding, workspace, original, privateDir, rootMarker: ".lcodex-root",
      readOnlyAssets: [], readOnlyDirectories: [], mode: "write", projectFiles: python ? [] : ["source.txt"], prompt: "Make a small change and verify it.",
      testCommand, key: "sk-synthetic-session-verify-only", ledger, signal: new AbortController().signal, priceConfirmedOn: localDay(),
      onIdentity: () => {}, onEvent: (method, params) => events.push({ method, params }),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body), n = requests.push(body);
        if (python && n === 2) assert.ok(body.input.some(item=>item.type==="function_call_output" && String(item.output).includes("\nPY_OK")), JSON.stringify(body.input.filter(i=>i.type==="function_call_output")));
        if (n === 7) {
          assert.ok(body.tools.some(tool=>tool.name==="apply_patch"));
          assert.ok(body.input.at(-1).content.includes("7/40"));
        }
        if (n === 9) {
          assert.match(body.input.at(-1).content, /no later tool has invalidated/);
          assert.ok(body.input.some(item => item.type === "function_call_output" && String(item.output).includes("VERIFIED")));
        }
        const item = n === 7
          ? { id: `i-${n}`, type: "custom_tool_call", name: "apply_patch", call_id: `c-${n}`, status: "completed",
            input: `*** Begin Patch\n*** Add File: ${"changed.txt"}\n+changed\n*** End Patch` }
          : n === 9 ? { id: "answer", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Actual verification completed.", annotations: [] }] }
          : { id: `i-${n}`, type: "function_call", name: "exec_command", call_id: `c-${n}`, status: "completed",
            arguments: JSON.stringify({ cmd: n === 1 || n === 8 ? testCommand : python ? "Write-Output " + n : "Get-Content -LiteralPath './source.txt' -Raw; Write-Output " + n }) };
        return responseFor(item, n);
      },
    });
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.ok(confirmedSessionExit(result));
    assert.equal(ledger.summary().requests,9);
    assert.equal(readFileSync(path.join(workspace,"changed.txt"),"utf8").trim(),"changed");
    assert.ok(!existsSync(path.join(original,"changed.txt")));
    clean = true;
  } finally { ledger.close(); if(clean) run.cleanup(); }
});
