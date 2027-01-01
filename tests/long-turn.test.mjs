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

// Set LCODEX_LONG_TURN=1 to cross the original native watchdog in real time.
const soak = process.env.LCODEX_LONG_TURN === "1";
test("deep turn handles fragmented reasoning and executes each command once", {timeout:soak?420000:90000},async()=>{
    const run = createRunDirectory("long turn");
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
    const policy = PROFILES.deep, budget = createTaskBudgetContext(root, binding, Date.now(), policy);
    ledger.bindProfile(budget.trialId, policy.requests);
    const events = [], bodies = [], ordinals = [];
    ledger.disableAmountCap("CNY");
    const started = Date.now();
    let ended = false;
    try {
      const result = await executeSession({
        engine: path.join(runtime, "codex/bin/codex.exe"), shell: path.join(runtime, "powershell/pwsh.exe"),
        node: path.join(runtime, "node/node.exe"), root, workspace, original, privateDir, policy, budgetBinding: binding,
        ledger, rootMarker: ".lcodex-root", mode: "write", projectFiles: ["result.txt"], readOnlyAssets: [], readOnlyDirectories: [],
        prompt: "Append once and inspect.", testCommand:"", workEvidence: new WorkEvidence("", async () => "unused"),
        signal:new AbortController().signal, key: "sk-synthetic-continuity-fixture", priceConfirmedOn: localDay(),
        onIdentity:()=>{},onEvent:method=>events.push(method),onRequestContext:info=>ordinals.push(info.requestOrdinal),
        fetchImpl:async (_url,init)=>{
          const n=bodies.push(JSON.parse(init.body));
          if(soak && n<=2) await new Promise(resolve=>setTimeout(resolve,155000));
          if(n===1)return responseFor(command(n,"Get-Content result.txt"),n);
          if(n===2)return responseFor(command(n,"Add-Content result.txt ONCE"),n,false,47000);
          return responseFor(answer,n);
        },
      });
      ended=result.processesEnded;
      assert.equal(result.status,"completed",String(result.code));
      assert.ok(confirmedSessionExit(result));
      if(soak)assert.ok(Date.now()-started>300000);
      assert.deepEqual(ordinals,[1,2,3]);
      assert.equal(events.filter(m=>m==="boundary/confirmedTool").length,2);
      assert.ok(!events.includes("item/reasoning/textDelta"));
      assert.ok(JSON.stringify(bodies[2].input).includes("abcd".repeat(47000)));
      assert.equal(readFileSync(path.join(original,"result.txt"),"utf8"),"BASE\n");
      assert.equal(readFileSync(path.join(workspace,"result.txt"),"utf8").replaceAll("\r",""),"BASE\nONCE\n");
    }finally{ledger.close();if(ended)run.cleanup();}
});
