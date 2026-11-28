import test, { after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BudgetLedger, P1_LIMITS } from "./budget.js";
import { createRunDirectory } from "./run-directory.js";
import { providerProfile, type ProviderId } from "../src/shared/providers.js";

const runs: ReturnType<typeof createRunDirectory>[] = [];
after(() => { for (const run of runs) run.cleanup(); });

function sample() {
  const run = createRunDirectory("budget-test");
  runs.push(run);
  const root = run.root;
  const file = path.join(root, "synthetic-ledger.jsonl");
  BudgetLedger.initialize(file);
  return { file, ledger: new BudgetLedger(file) };
}

test("reservations survive restart and unknown usage blocks subsequent requests", () => {
  const { file, ledger } = sample();
  const id = ledger.reserve("trial-1", 100_000);
  assert.throws(() => ledger.reserve("trial-2", 1), /PENDING_RECONCILIATION/);
  ledger.close();
  const recovered = new BudgetLedger(file);
  try {
    assert.equal(recovered.summary().committedMicros, 100_000);
    assert.equal(recovered.summary().pending, 1);
    assert.throws(() => recovered.reserve("trial-2", 1), /PENDING_RECONCILIATION/);
    recovered.settle(id, 12_345);
    assert.equal(recovered.summary().estimatedMicros, 12_345);
  } finally { recovered.close(); }
});

test("trial budget includes earlier requests, retries cannot reset it", () => {
  const { ledger } = sample();
  try {
    const first = ledger.reserve("trial", 700_000);
    ledger.settle(first, 600_000);
    assert.throws(() => ledger.reserve("trial", 400_001), /TRIAL_LIMIT/);
    const second = ledger.reserve("trial", 400_000);
    ledger.settle(second, 400_000);
    assert.throws(() => ledger.reserve("trial", 1), /TRIAL_LIMIT/);
  } finally { ledger.close(); }
});

test("total budget spans trials and process restarts", () => {
  const { file, ledger } = sample();
  for (let i = 0; i < 10; i++) {
    const id = ledger.reserve(`trial-${i}`, 1_000_000);
    ledger.settle(id, 1_000_000);
  }
  ledger.close();
  const recovered = new BudgetLedger(file);
  try { assert.throws(() => recovered.reserve("another", 1), /TOTAL_LIMIT/); }
  finally { recovered.close(); }
});

test("a cost above reservation is recorded and halts new requests", () => {
  const { file, ledger } = sample();
  const id = ledger.reserve("trial", 10);
  ledger.settle(id, 11);
  assert.equal(ledger.summary().estimatedMicros, 11);
  assert.throws(() => ledger.reserve("another", 10), /ESTIMATE_OVERRUN/);
  ledger.close();
  const recovered = new BudgetLedger(file);
  try { assert.equal(recovered.summary().overrun, true); }
  finally { recovered.close(); }
});

test("concurrent writers and implicit reset are refused", () => {
  const { file, ledger } = sample();
  try {
    assert.throws(() => new BudgetLedger(file), /EEXIST/);
    assert.throws(() => BudgetLedger.initialize(file), /EEXIST/);
    assert.throws(() => new BudgetLedger(`${file}.missing`), /LEDGER_MISSING/);
  } finally { ledger.close(); }
});

test("malformed or partial ledger fails closed", () => {
  const { file, ledger } = sample();
  ledger.close();
  writeFileSync(file, '{"type":"init"');
  assert.throws(() => new BudgetLedger(file), /CORRUPT/);
});

test("invalid amounts and duplicate settlement do not create free budget", () => {
  const { ledger } = sample();
  try {
    for (const invalid of [-1, 0, NaN, Infinity, 0.1]) {
      assert.throws(() => ledger.reserve("trial", invalid), /INVALID_RESERVATION/);
    }
    const id = ledger.reserve("trial", 10);
    assert.throws(() => ledger.settle(id, -1), /INVALID_SETTLEMENT/);
    ledger.settle(id, 1);
    assert.throws(() => ledger.settle(id, 0), /INVALID_SETTLEMENT/);
  } finally { ledger.close(); }
});

test("request count remains bounded even for zero billed usage", () => {
  const { ledger } = sample();
  try {
    for (let i = 0; i < 8; i++) ledger.settle(ledger.reserve("trial", 1), 0);
    assert.throws(() => ledger.reserve("trial", 1), /REQUEST_LIMIT/);
  } finally { ledger.close(); }
});

test("explicit unknown reconciliation consumes the full reservation and survives restart", () => {
  const { file, ledger } = sample();
  const id = ledger.reserve("trial", 250_000);
  ledger.accountUnknown(id);
  assert.equal(ledger.summary().estimatedMicros, 0);
  assert.equal(ledger.summary().unknownMicros, 250_000);
  assert.equal(ledger.summary().committedMicros, 250_000);
  assert.throws(() => ledger.settle(id, 0), /INVALID_SETTLEMENT/);
  assert.throws(() => ledger.accountUnknown(id), /INVALID_RECONCILIATION/);
  ledger.close();
  const recovered = new BudgetLedger(file);
  try {
    assert.equal(recovered.summary().unknownMicros, 250_000);
    assert.throws(() => recovered.reserve("trial", 750_001), /TRIAL_LIMIT/);
    recovered.settle(recovered.reserve("trial", 750_000), 750_000);
  } finally { recovered.close(); }
});

test("personal budget changes preserve prior consumption while development limits remain fixed", () => {
  const { file, ledger } = sample();
  assert.throws(() => ledger.configure({ totalMicros: 20_000_000, trialMicros: 1_000_000, requestsPerTrial: 8 }), /CONFIGURATION_REFUSED/);
  ledger.close();
  const personalFile = file + ".personal";
  BudgetLedger.initialize(personalFile, { totalMicros: 500_000, trialMicros: 250_000, requestsPerTrial: 8 }, "personal");
  assert.throws(() => new BudgetLedger(personalFile), /CORRUPT/);
  const personal = new BudgetLedger(personalFile, "personal");
  personal.accountUnknown(personal.reserve("first", 250_000));
  assert.throws(() => personal.configure({ totalMicros: 200_000, trialMicros: 200_000, requestsPerTrial: 8 }), /WRONG_LIMITS/);
  personal.configure({ totalMicros: 1_000_000, trialMicros: 500_000, requestsPerTrial: 8 });
  personal.accountUnknown(personal.reserve("first", 250_000));
  assert.throws(() => personal.reserve("first", 1), /TRIAL_LIMIT/);
  personal.close();
  const resumed = new BudgetLedger(personalFile, "personal");
  try { assert.equal(resumed.summary().committedMicros, 500_000); assert.equal(resumed.limits().totalMicros, 1_000_000); }
  finally { resumed.close(); }
});

test("a named development authorization survives restart without changing other trials or total usage", () => {
  const { file, ledger } = sample();
  ledger.settle(ledger.reserve("old", 600_000), 600_000);
  ledger.authorizeDevelopmentTrial("approved-source", 2_000_000, "user-source-review");
  assert.throws(() => ledger.reserve("other", 1_000_001), /TRIAL_LIMIT/);
  assert.throws(() => ledger.reserve("old", 400_001), /TRIAL_LIMIT/);
  ledger.settle(ledger.reserve("approved-source", 1_500_000), 1_500_000);
  ledger.close();
  const resumed = new BudgetLedger(file);
  try {
    assert.equal(resumed.summary().committedMicros, 2_100_000);
    assert.equal(resumed.limits().totalMicros, 10_000_000);
    assert.equal(resumed.limits().trialMicros, 1_000_000);
    assert.equal(resumed.trialLimit("approved-source"), 2_000_000);
    assert.throws(() => resumed.reserve("approved-source", 500_001), /TRIAL_LIMIT/);
    resumed.accountUnknown(resumed.reserve("approved-source", 500_000));
    assert.throws(() => resumed.reserve("approved-source", 1), /TRIAL_LIMIT/);
  } finally { resumed.close(); }
});

test("an authorization cannot be recycled, extend an existing trial or bypass pending usage", () => {
  const { ledger } = sample();
  try {
    ledger.authorizeDevelopmentTrial("approved", 2_000_000, "one-user-decision");
    assert.throws(() => ledger.authorizeDevelopmentTrial("another", 2_000_000, "one-user-decision"), /AUTHORIZATION_REUSED/);
    assert.throws(() => ledger.authorizeDevelopmentTrial("approved", 3_000_000, "new-decision"), /AUTHORIZATION_REUSED/);
    assert.throws(() => ledger.authorizeDevelopmentTrial("invalid", 10_000_001, "new-decision"), /AUTHORIZATION_INVALID/);
    const pending = ledger.reserve("old", 10);
    assert.throws(() => ledger.authorizeDevelopmentTrial("old", 2_000_000, "new-decision"), /AUTHORIZATION_REUSED/);
    assert.throws(() => ledger.authorizeDevelopmentTrial("new", 2_000_000, "new-decision"), /PENDING_RECONCILIATION/);
    ledger.settle(pending, 10);
    for (let i = 0; i < 8; i++) ledger.settle(ledger.reserve("approved", 1), 0);
    assert.throws(() => ledger.reserve("approved", 1), /REQUEST_LIMIT/);
  } finally { ledger.close(); }
});

test("authorized trials still share the original total ceiling", () => {
  const { ledger } = sample();
  try {
    ledger.authorizeDevelopmentTrial("approved", 2_000_000, "one-user-decision");
    ledger.settle(ledger.reserve("approved", 2_000_000), 2_000_000);
    for (let i = 0; i < 8; i++) ledger.settle(ledger.reserve(`normal-${i}`, 1_000_000), 1_000_000);
    assert.equal(ledger.summary().committedMicros, 10_000_000);
    assert.throws(() => ledger.reserve("next", 1), /TOTAL_LIMIT/);
  } finally { ledger.close(); }
});

test("development-only authorization is unavailable to personal profiles", () => {
  const { file, ledger } = sample(); ledger.close();
  const personalFile = file + ".personal";
  BudgetLedger.initialize(personalFile, { totalMicros: 3_000_000, trialMicros: 1_000_000, requestsPerTrial: 8 }, "personal");
  const personal = new BudgetLedger(personalFile, "personal");
  try { assert.throws(() => personal.authorizeDevelopmentTrial("source", 2_000_000, "decision"), /AUTHORIZATION_REFUSED/); }
  finally { personal.close(); }
});

test("malformed persisted authorizations cannot become implicit string IDs", () => {
  for (const values of [{ trial: null, decision: "decision" }, { trial: "source", decision: null }, { decision: "decision" }]) {
    const { file, ledger } = sample(); ledger.close();
    appendFileSync(file, JSON.stringify({ type: "authorize-trial", limitMicros: 2_000_000, ...values }) + "\n");
    assert.throws(() => new BudgetLedger(file), /CORRUPT/);
  }
});

function replaceWhileOpen(provider: ProviderId, pendingOriginal: boolean) {
  const run = createRunDirectory("budget live replacement"); runs.push(run);
  const profile = providerProfile(provider), scope = provider === "openai" ? "personal" : "development";
  const file = path.join(run.root, "live.jsonl"), archived = path.join(run.root, "original.jsonl");
  const incoming = path.join(run.root, "replacement.jsonl");
  BudgetLedger.initialize(file, P1_LIMITS, scope, profile.currency);
  BudgetLedger.initialize(incoming, P1_LIMITS, scope, profile.currency);
  const ledger = new BudgetLedger(file, scope, profile.currency);
  try {
    ledger.settle(ledger.reserve("known-original", 123_000), 1_234);
    const reservation = pendingOriginal ? ledger.reserve("original-pending", 250_000) : undefined;
    const identity = ledger.identity(), originalSummary = ledger.summary();
    const replacement = new BudgetLedger(incoming, scope, profile.currency);
    let replacementSummary: ReturnType<BudgetLedger["summary"]>;
    try {
      replacement.reserve("replacement-pending", 456_000);
      replacementSummary = replacement.summary();
    } finally { replacement.close(); }
    const before = { original: readFileSync(file), replacement: readFileSync(incoming), lock: readFileSync(file + ".lock") };
    // Both files remain inside this owned synthetic run. Keep the original file
    // alive so replacement cannot accidentally reuse its filesystem identity.
    assert.equal(path.dirname(file), run.root); assert.equal(path.dirname(archived), run.root); assert.equal(path.dirname(incoming), run.root);
    try { renameSync(file, archived); renameSync(incoming, file); }
    catch (error) {
      // Do not silently skip the security regression if a host cannot reproduce
      // the live rename. It is an explicit local filesystem acceptance gate.
      const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
      throw new Error(`BUDGET_REPLACEMENT_FIXTURE_RENAME_BLOCKED_${code}`);
    }
    const bytes = () => ({ original: readFileSync(archived), replacement: readFileSync(file), lock: readFileSync(file + ".lock") });
    assert.deepEqual(bytes(), before);
    return { file, archived, ledger, reservation, identity, before, bytes, originalSummary, replacementSummary,
      open: (target: string) => new BudgetLedger(target, scope, profile.currency) };
  } catch (error) { ledger.close(); throw error; }
}

for (const provider of ["deepseek", "openai"] as const) {
  for (const operation of ["identity", "reserve", "settle"] as const) {
    test(`${provider}: live same-path ledger replacement rejects ${operation} before changing either ledger`, () => {
      // Each operation gets a fresh live instance. In particular reserve and
      // settle must detect replacement themselves, without an earlier identity
      // check having already poisoned the instance.
      const f = replaceWhileOpen(provider, operation === "settle");
      try {
        let failure: unknown;
        try {
          if (operation === "identity") f.ledger.identity();
          else if (operation === "reserve") f.ledger.reserve("stale-next-request", 250_000);
          else { assert.ok(f.reservation); f.ledger.settle(f.reservation, 1); }
        } catch (error) { failure = error; }
        assert.deepEqual(f.bytes(), f.before, "Neither original, replacement nor the held lock may be altered");
        assert.ok(failure instanceof Error, "The stale live object must refuse the operation");
        assert.equal(failure.message, "BUDGET_LEDGER_CHANGED");
        let liveSummary: ReturnType<BudgetLedger["summary"]> | undefined;
        try { liveSummary = f.ledger.summary(); }
        catch (error) { assert.match(error instanceof Error ? error.message : String(error), /^BUDGET_(CLOSED|LEDGER_CHANGED)$/); }
        if (liveSummary) assert.deepEqual(liveSummary, f.originalSummary, "A stale instance cannot report an unpersisted reserve or settlement");
        f.ledger.close();
        const original = f.open(f.archived);
        try {
          assert.deepEqual(original.summary(), f.originalSummary, "A failed settlement is not recorded or reported as paid");
          if (operation === "settle") assert.deepEqual(original.pendingRequests(), [{ id: f.reservation, maxMicros: 250_000 }]);
        } finally { original.close(); }
        const replacement = f.open(f.file);
        try {
          assert.deepEqual(replacement.summary(), f.replacementSummary);
          assert.equal(replacement.summary().pending, 1, "The replacement's pending reservation remains authoritative");
          assert.notEqual(replacement.identity(), f.identity);
        } finally { replacement.close(); }
        assert.deepEqual(readFileSync(f.archived), f.before.original);
        assert.deepEqual(readFileSync(f.file), f.before.replacement);
      } finally { f.ledger.close(); }
    });
  }
}
