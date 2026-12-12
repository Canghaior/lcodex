import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { PROFILES } from "../src/shared/execution.js";
import { validCommand } from "../src/shared/contracts.js";
import { createRunDirectory } from "./run-directory.js";
import { TaskLimits } from "./task-limits.js";
import { BudgetLedger } from "./budget.js";
import { SessionProgress } from "./session-progress.js";

for (const [profile, policy] of Object.entries(PROFILES)) {
  test(`${profile} persists counters and the original deadline, request seven permits editing`, () => {
    const run = createRunDirectory("execution profile"), file = path.join(run.root, "limits.jsonl");
    const trial = "desktop-" + randomUUID();
    TaskLimits.create(file, 10, trial, policy);
    let limits = new TaskLimits(file, () => 10, trial, policy);
    try {
      for (let n = 1; n <= 7; n++) limits.request();
      const progress = new SessionProgress("npm.cmd test", true, policy);
      assert.equal(progress.verificationOnly(7), false);
      assert.doesNotMatch(progress.instruction(7), /Only the configured/);
      assert.doesNotMatch(progress.instruction(policy.requests), /Finish the necessary patch/);
      limits.close();
      assert.throws(() => new TaskLimits(file, () => 10, trial), /TASK_STATE_INVALID/);
      limits = new TaskLimits(file, () => 99, trial, policy);
      assert.equal(limits.window().deadline, 10 + policy.durationMs);
      for (let n = 7; n < policy.requests; n++) limits.request();
      assert.throws(() => limits.request(), /TASK_REQUEST_LIMIT/);
    } finally { limits.close(); run.cleanup(); }
  });
  test(`${profile} retains the personal request cap across ledger reopens`, () => {
    const run = createRunDirectory("profile amounts"), file = path.join(run.root, "ledger.jsonl");
    const trial = "desktop-" + randomUUID();
    BudgetLedger.initialize(file, undefined, "personal");
    let ledger = new BudgetLedger(file, "personal");
    try {
      ledger.bindProfile(trial, policy.requests);
      for (let n = 0; n < policy.requests; n++) ledger.settle(ledger.reserve(trial, 100), 50);
      ledger.close();
      ledger = new BudgetLedger(file, "personal");
      assert.equal(ledger.summary().committedMicros, policy.requests * 50);
      assert.throws(() => ledger.reserve(trial, 1), /BUDGET_REQUEST_LIMIT/);
      assert.throws(() => ledger.bindProfile(trial, 100), /BUDGET_PROFILE_REFUSED/);
      const other = "desktop-" + randomUUID();
      ledger.bindProfile(other, policy.requests);
      assert.throws(() => ledger.reserve(other, 1_000_001), /BUDGET_TRIAL_LIMIT/);
    } finally { ledger.close(); run.cleanup(); }
  });
}

test("development budget is never upgraded, IPC accepts only preset names", () => {
  const run = createRunDirectory("dev profiles"), file = path.join(run.root, "ledger.jsonl");
  BudgetLedger.initialize(file);
  const ledger = new BudgetLedger(file);
  try {
    assert.throws(() => ledger.bindProfile("desktop-" + randomUUID(), 100), /BUDGET_PROFILE_REFUSED/);
    const cmd = { type: "send", chatId: randomUUID(), text: "test" };
    for (const profile of Object.keys(PROFILES)) assert.ok(validCommand({ ...cmd, profile }));
    for (const profile of ["constructor", "toString", "", 100, { requests: 100 }]) assert.ok(!validCommand({ ...cmd, profile }));
    assert.ok(!validCommand({ ...cmd, profile: "quick", limits: PROFILES.deep }));
  } finally { ledger.close(); run.cleanup(); }
});
