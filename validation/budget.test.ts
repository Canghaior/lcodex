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

test("authorized 30 CNY development event preserves the journal and retires the historical one-off",()=>{
  const {file,ledger}=sample();
  ledger.authorizeDevelopmentTrial("legacy",2_000_000,"historical");
  ledger.settle(ledger.reserve("legacy",1_500_000),1_200_000);
  const pending=ledger.reserve("first",100000);
  const read=()=>({identity:ledger.identity(),...ledger.summary()});
  assert.throws(()=>ledger.approveDevelopmentCeiling(read()),/CEILING_REFUSED/);
  ledger.settle(pending,30000);
  const before=readFileSync(file),state=read();
  assert.throws(()=>ledger.approveDevelopmentCeiling({...state,requests:0}),/CEILING_REFUSED/);
  ledger.approveDevelopmentCeiling(state);
  assert.deepEqual(read(),state);
  assert.ok(readFileSync(file).subarray(0,before.length).equals(before));
  ledger.close();
  const l=new BudgetLedger(file);
  try {
    assert.deepEqual(l.limits(),{...P1_LIMITS,totalMicros:30_000_000});
    assert.throws(()=>l.approveDevelopmentCeiling(state),/CEILING_REFUSED/);
    assert.throws(()=>l.authorizeDevelopmentTrial("new",2_000_000,"extra"),/REFUSED/);
    for(const [trial,n] of [["legacy",1],["first",970001],["second",1000001]] as const)
      assert.throws(()=>l.reserve(trial,n),/TRIAL_LIMIT/);
    for(let i=0;i<28;i++)l.settle(l.reserve("other-"+i,1_000_000),1_000_000);
    l.checkReservation("last",770000);
    assert.throws(()=>l.reserve("last",770001),/TOTAL_LIMIT/);
  }finally{l.close();}
  appendFileSync(file,readFileSync(file,"utf8").split("\n")[6]+"\n");
  assert.throws(()=>new BudgetLedger(file),/CORRUPT/);
});

function personalDollarSample() {
  const run = createRunDirectory("budget dollar amount mode"); runs.push(run);
  const file = path.join(run.root, "synthetic-usd-ledger.jsonl");
  BudgetLedger.initialize(file, P1_LIMITS, "personal", "USD");
  return { file, ledger: new BudgetLedger(file, "personal", "USD") };
}

test("existing CNY and USD ledgers start amount-capped and only personal USD can disable the cap", () => {
  for (const [scope, currency] of [["development", "CNY"], ["personal", "CNY"], ["personal", "USD"]] as const) {
    const run = createRunDirectory(`budget default ${scope} ${currency}`); runs.push(run);
    const file = path.join(run.root, "ledger.jsonl");
    BudgetLedger.initialize(file, P1_LIMITS, scope, currency);
    const ledger = new BudgetLedger(file, scope, currency), initialBytes = readFileSync(file);
    try {
      assert.equal(ledger.amountUncapped(), false);
      assert.throws(() => ledger.reserve("trial", P1_LIMITS.trialMicros + 1), /BUDGET_TRIAL_LIMIT/);
      if (currency === "CNY") {
        assert.throws(() => ledger.disableAmountCap(), /BUDGET_CONFIGURATION_REFUSED/);
        assert.equal(ledger.amountUncapped(), false);
        assert.deepEqual(readFileSync(file), initialBytes);
      }
    } finally { ledger.close(); }
    const recovered = new BudgetLedger(file, scope, currency);
    try { assert.equal(recovered.amountUncapped(), false); assert.equal(recovered.summary().requests, 0); }
    finally { recovered.close(); }
  }
});

test("disabling USD amount caps appends history without changing known or unknown consumption and survives restart", () => {
  const { file, ledger } = personalDollarSample();
  let expected: ReturnType<BudgetLedger["summary"]>, identity: string;
  try {
    ledger.settle(ledger.reserve("existing", 150_000), 100_000);
    ledger.accountUnknown(ledger.reserve("existing", 50_000));
    const history = readFileSync(file, "utf8"), before = ledger.summary();
    identity = ledger.identity();
    ledger.disableAmountCap();
    assert.equal(ledger.amountUncapped(), true);
    assert.deepEqual(ledger.summary(), before);
    assert.equal(ledger.identity(), identity);
    assert.ok(readFileSync(file, "utf8").startsWith(history));
    assert.deepEqual(ledger.limits(), P1_LIMITS, "Disabling caps does not rewrite stored positive limits");
    ledger.settle(ledger.reserve("existing", 20_000_000), 20_000_000);
    expected = { committedMicros: 20_150_000, estimatedMicros: 20_100_000, unknownMicros: 50_000,
      pending: 0, overrun: false, requests: 3 };
    assert.deepEqual(ledger.summary(), expected);
  } finally { ledger.close(); }
  const history = readFileSync(file), recovered = new BudgetLedger(file, "personal", "USD");
  try {
    assert.equal(recovered.amountUncapped(), true);
    assert.equal(recovered.identity(), identity!);
    assert.deepEqual(recovered.summary(), expected!);
    assert.deepEqual(readFileSync(file), history, "Replay cannot rewrite prior requests, settlements or settings");
  } finally { recovered.close(); }
});

test("USD amount mode changes and restart cannot reset the original trial's eight-request ceiling", () => {
  const { file, ledger } = personalDollarSample();
  try {
    for (let i = 0; i < 7; i++) ledger.settle(ledger.reserve("same-trial", 100), 100);
    ledger.disableAmountCap();
    ledger.configure({ totalMicros: 2_000_000, trialMicros: 1_000_000, requestsPerTrial: 8 });
    assert.equal(ledger.amountUncapped(), false);
    ledger.disableAmountCap();
    ledger.settle(ledger.reserve("same-trial", 20_000_000), 20_000_000);
    assert.equal(ledger.summary().requests, 8);
    assert.equal(ledger.summary().committedMicros, 20_000_700);
    assert.throws(() => ledger.reserve("same-trial", 1), /BUDGET_REQUEST_LIMIT/);
  } finally { ledger.close(); }
  const recovered = new BudgetLedger(file, "personal", "USD");
  try {
    assert.equal(recovered.amountUncapped(), true);
    assert.throws(() => recovered.reserve("same-trial", 1), /BUDGET_REQUEST_LIMIT/);
    recovered.configure({ totalMicros: 25_000_000, trialMicros: 25_000_000, requestsPerTrial: 8 });
    assert.throws(() => recovered.reserve("same-trial", 1), /BUDGET_REQUEST_LIMIT/);
    recovered.disableAmountCap();
    assert.throws(() => recovered.reserve("same-trial", 1), /BUDGET_REQUEST_LIMIT/);
    assert.equal(recovered.summary().requests, 8);
  } finally { recovered.close(); }
});

test("uncapped USD keeps unknown in-flight usage pending across settings changes and restart", () => {
  const { file, ledger } = personalDollarSample();
  let id: string;
  try {
    ledger.disableAmountCap();
    id = ledger.reserve("unknown", 20_000_000);
    const before = ledger.summary();
    assert.throws(() => ledger.reserve("next", 1), /BUDGET_PENDING_RECONCILIATION/);
    ledger.configure({ totalMicros: 30_000_000, trialMicros: 30_000_000, requestsPerTrial: 8 });
    ledger.disableAmountCap();
    assert.deepEqual(ledger.summary(), before);
    assert.throws(() => ledger.reserve("next", 1), /BUDGET_PENDING_RECONCILIATION/);
  } finally { ledger.close(); }
  const recovered = new BudgetLedger(file, "personal", "USD");
  try {
    assert.equal(recovered.amountUncapped(), true);
    assert.equal(recovered.summary().requests, 1);
    assert.deepEqual(recovered.pendingRequests(), [{ id: id!, maxMicros: 20_000_000 }]);
    assert.throws(() => recovered.reserve("next", 1), /BUDGET_PENDING_RECONCILIATION/);
    recovered.accountUnknown(id!);
    assert.equal(recovered.summary().unknownMicros, 20_000_000);
    assert.equal(recovered.summary().estimatedMicros, 0);
    recovered.settle(recovered.reserve("next", 20_000_000), 0);
    assert.equal(recovered.summary().committedMicros, 20_000_000);
    assert.equal(recovered.summary().requests, 2);
  } finally { recovered.close(); }
});

test("uncapped USD records an estimate overrun truthfully and still blocks new requests after restart", () => {
  const { file, ledger } = personalDollarSample();
  try {
    ledger.disableAmountCap();
    ledger.settle(ledger.reserve("overrun", 2_000_000), 2_000_001);
    assert.equal(ledger.summary().estimatedMicros, 2_000_001);
    assert.equal(ledger.summary().overrun, true);
    ledger.disableAmountCap();
    assert.throws(() => ledger.reserve("next", 1), /BUDGET_ESTIMATE_OVERRUN/);
  } finally { ledger.close(); }
  const recovered = new BudgetLedger(file, "personal", "USD");
  try {
    assert.equal(recovered.amountUncapped(), true);
    assert.equal(recovered.summary().committedMicros, 2_000_001);
    assert.equal(recovered.summary().overrun, true);
    assert.throws(() => recovered.reserve("next", 1), /BUDGET_ESTIMATE_OVERRUN/);
  } finally { recovered.close(); }
});

test("positive USD configuration restores caps without retroactively rejecting uncapped history", () => {
  const { file, ledger } = personalDollarSample();
  try {
    ledger.disableAmountCap();
    ledger.settle(ledger.reserve("old-trial", 1_500_000), 1_500_000);
    const before = readFileSync(file), summary = ledger.summary();
    for (const invalid of [
      { totalMicros: 1_000_000_001, trialMicros: 1_000_000, requestsPerTrial: 8 },
      { totalMicros: 0, trialMicros: 0, requestsPerTrial: 8 },
      { totalMicros: Infinity, trialMicros: 250_000, requestsPerTrial: 8 },
      { totalMicros: 2_000_000, trialMicros: 250_000.5, requestsPerTrial: 8 },
      { totalMicros: 2_000_000, trialMicros: 250_000, requestsPerTrial: 9 },
    ]) {
      assert.throws(() => ledger.configure(invalid), /BUDGET_WRONG_LIMITS/);
      assert.equal(ledger.amountUncapped(), true);
      assert.deepEqual(ledger.summary(), summary);
      assert.deepEqual(readFileSync(file), before);
    }
    // The new trial cap constrains subsequent reservations; it does not rewrite
    // the previous uncapped request or require that old trial to fit the new cap.
    ledger.configure({ totalMicros: 2_000_000, trialMicros: 250_000, requestsPerTrial: 8 });
    assert.equal(ledger.amountUncapped(), false);
    assert.throws(() => ledger.reserve("old-trial", 1), /BUDGET_TRIAL_LIMIT/);
    assert.throws(() => ledger.reserve("new-trial", 250_001), /BUDGET_TRIAL_LIMIT/);
    ledger.settle(ledger.reserve("new-trial", 250_000), 250_000);
  } finally { ledger.close(); }
  const recovered = new BudgetLedger(file, "personal", "USD");
  try {
    assert.equal(recovered.amountUncapped(), false);
    assert.deepEqual(recovered.limits(), { totalMicros: 2_000_000, trialMicros: 250_000, requestsPerTrial: 8 });
    assert.equal(recovered.summary().committedMicros, 1_750_000);
    assert.equal(recovered.summary().requests, 2);
    assert.throws(() => recovered.reserve("old-trial", 1), /BUDGET_TRIAL_LIMIT/);
    assert.throws(() => recovered.reserve("third-trial", 250_001), /BUDGET_TOTAL_LIMIT/);
    recovered.settle(recovered.reserve("third-trial", 250_000), 250_000);
    assert.throws(() => recovered.reserve("fourth-trial", 1), /BUDGET_TOTAL_LIMIT/);
  } finally { recovered.close(); }
});

test("USD caps can be restored and exhausted even when uncapped history exceeds the highest setting", () => {
  const { file, ledger } = personalDollarSample();
  const caps = { totalMicros: 1_000_000_000, trialMicros: 1_000_000, requestsPerTrial: 8 };
  try {
    ledger.disableAmountCap();
    ledger.settle(ledger.reserve("old", caps.totalMicros + 1), caps.totalMicros + 1);
    const before = ledger.summary(), history = readFileSync(file);
    ledger.configure(caps);
    assert.equal(ledger.amountUncapped(), false);
    assert.deepEqual(ledger.summary(), before);
    assert.ok(readFileSync(file).subarray(0, history.length).equals(history));
    assert.throws(() => ledger.reserve("new", 1), /BUDGET_TOTAL_LIMIT/);
  } finally { ledger.close(); }
  const recovered = new BudgetLedger(file, "personal", "USD");
  try {
    assert.equal(recovered.amountUncapped(), false);
    assert.deepEqual(recovered.limits(), caps);
    assert.equal(recovered.summary().committedMicros, caps.totalMicros + 1);
    assert.throws(() => recovered.reserve("new", 1), /BUDGET_TOTAL_LIMIT/);
  } finally { recovered.close(); }
});

test("persisted amount-cap disabling is rejected in both CNY scopes and malformed USD events", () => {
  for (const scope of ["development", "personal"] as const) {
    const run = createRunDirectory(`budget forbidden mode ${scope}`); runs.push(run);
    const file = path.join(run.root, "ledger.jsonl");
    BudgetLedger.initialize(file, P1_LIMITS, scope, "CNY");
    appendFileSync(file, JSON.stringify({ type: "amount-cap-disabled" }) + "\n");
    const before = readFileSync(file);
    assert.throws(() => new BudgetLedger(file, scope, "CNY"), /BUDGET_CORRUPT/);
    assert.deepEqual(readFileSync(file), before);
  }
  const { file, ledger } = personalDollarSample(); ledger.close();
  appendFileSync(file, JSON.stringify({ type: "amount-cap-disabled", enabled: false }) + "\n");
  assert.throws(() => new BudgetLedger(file, "personal", "USD"), /BUDGET_CORRUPT/);
});

test("later USD settings cannot retroactively authorize a previously over-cap reservation", () => {
  for (const laterSetting of [
    { type: "amount-cap-disabled" },
    { type: "limits", limits: { totalMicros: 20_000_000, trialMicros: 2_000_000, requestsPerTrial: 8 } },
  ]) {
    const { file, ledger } = personalDollarSample(); ledger.close();
    appendFileSync(file, [
      { type: "reserve", id: "invalid-before-setting", trial: "old-trial", maxMicros: 1_000_001 },
      { type: "settle", id: "invalid-before-setting", actualMicros: 1_000_001 },
      laterSetting,
    ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
    const before = readFileSync(file);
    assert.throws(() => new BudgetLedger(file, "personal", "USD"), /BUDGET_CORRUPT/);
    assert.deepEqual(readFileSync(file), before);
  }
});

test("uncapped USD still refuses unsafe integer accumulation without changing known or unknown amounts", () => {
  for (const known of [true, false]) {
    const { file, ledger } = personalDollarSample();
    try {
      ledger.disableAmountCap();
      const first = ledger.reserve("large", Number.MAX_SAFE_INTEGER - 1);
      if (known) ledger.settle(first, Number.MAX_SAFE_INTEGER - 1); else ledger.accountUnknown(first);
      const before = readFileSync(file), summary = ledger.summary();
      assert.throws(() => ledger.reserve("large", 2), /BUDGET_PRECISION_LIMIT/);
      assert.throws(() => ledger.reserve("other", 2), /BUDGET_PRECISION_LIMIT/);
      assert.deepEqual(ledger.summary(), summary); assert.deepEqual(readFileSync(file), before);
      // The configurable maximum still applies when turning the cap back on.
      assert.throws(() => ledger.configure({ totalMicros: 1_000_000_001, trialMicros: 1_000_000_000, requestsPerTrial: 8 }), /BUDGET_WRONG_LIMITS/);
      assert.equal(ledger.amountUncapped(), true); assert.deepEqual(readFileSync(file), before);
      const last = ledger.reserve("last", 1), pendingBytes = readFileSync(file), pending = ledger.summary();
      assert.throws(() => ledger.settle(last, 2), /BUDGET_PRECISION_LIMIT/);
      assert.deepEqual(ledger.summary(), pending); assert.deepEqual(readFileSync(file), pendingBytes);
      ledger.settle(last, 1);
      assert.equal(ledger.summary().committedMicros, Number.MAX_SAFE_INTEGER);
      assert.equal(ledger.summary().estimatedMicros, known ? Number.MAX_SAFE_INTEGER : 1);
      assert.equal(ledger.summary().unknownMicros, known ? 0 : Number.MAX_SAFE_INTEGER - 1);
    } finally { ledger.close(); }
    const recovered = new BudgetLedger(file, "personal", "USD");
    try {
      assert.equal(recovered.amountUncapped(), true);
      assert.equal(recovered.summary().committedMicros, Number.MAX_SAFE_INTEGER);
      assert.equal(recovered.summary().requests, 2);
      assert.throws(() => recovered.reserve("next", 1), /BUDGET_PRECISION_LIMIT/);
    } finally { recovered.close(); }
    appendFileSync(file, JSON.stringify({ type: "reserve", id: "unsafe-sum", trial: "next", maxMicros: 1 }) + "\n");
    assert.throws(() => new BudgetLedger(file, "personal", "USD"), /BUDGET_CORRUPT/);
  }
});

test("closed USD ledgers cannot change amount mode or append a settings event", () => {
  for (const uncapped of [false, true]) {
    const { file, ledger } = personalDollarSample();
    if (uncapped) ledger.disableAmountCap();
    ledger.close();
    const before = readFileSync(file);
    assert.throws(() => ledger.disableAmountCap(), /BUDGET_CONFIGURATION_REFUSED/);
    assert.throws(() => ledger.configure(P1_LIMITS), /BUDGET_CONFIGURATION_REFUSED/);
    assert.deepEqual(readFileSync(file), before);
    const recovered = new BudgetLedger(file, "personal", "USD");
    try { assert.equal(recovered.amountUncapped(), uncapped); assert.equal(recovered.summary().requests, 0); }
    finally { recovered.close(); }
  }
});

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
