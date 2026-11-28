import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { BudgetLedger, P1_LIMITS } from "../dist/validation/budget.js";
import { TaskLimits, TASK_LIMITS } from "../dist/validation/task-limits.js";
import { providerProfile } from "../dist/src/shared/providers.js";
import { createTaskBudgetContext, readTaskBudgetContext, TASK_BUDGET_CONTEXT_FILE, TASK_LIMITS_FILE } from "../dist/src/main/engine/task-budget-context.js";

const startedAt = 1_700_000_000_000;
const hash = value => createHash("sha256").update(value).digest("hex");
function fixture(provider = "deepseek") {
  const run = createRunDirectory("task budget synthetic"), root = path.join(run.root, randomUUID());
  mkdirSync(root);
  const profile = providerProfile(provider), scope = provider === "openai" ? "personal" : "development";
  const ledgerFile = path.join(run.root, "usage.jsonl");
  BudgetLedger.initialize(ledgerFile, P1_LIMITS, scope, profile.currency);
  const openLedger = () => new BudgetLedger(ledgerFile, scope, profile.currency);
  const ledger = openLedger();
  let binding;
  try {
    // A pre-existing, settled entry must survive context creation and every
    // refused recovery. No test uses a real key, model, HTTP or user ledger.
    const known = ledger.reserve("known-entry", 250_000); ledger.settle(known, 1_250);
    binding = { taskId: randomUUID(), chatId: randomUUID(), projectId: randomUUID(), projectLockId: hash("synthetic-project"),
      provider, model: profile.id, currency: profile.currency, ledgerIdentity: ledger.identity() };
  } finally { ledger.close(); }
  return { run, root, binding, ledgerFile, scope, profile, openLedger, knownLedger: readFileSync(ledgerFile),
    contextFile: path.join(root, TASK_BUDGET_CONTEXT_FILE), limitsFile: path.join(root, TASK_LIMITS_FILE) };
}
const files = root => Object.fromEntries(readdirSync(root).sort().map(name => [name, readFileSync(path.join(root, name))]));
const contextValue = f => JSON.parse(readFileSync(f.contextFile, "utf8"));
const writeContext = (f, value) => writeFileSync(f.contextFile, JSON.stringify(value) + "\n");
const rewriteHeader = (f, update) => {
  const lines = readFileSync(f.limitsFile, "utf8").trimEnd().split("\n");
  lines[0] = JSON.stringify(update(JSON.parse(lines[0]))); writeFileSync(f.limitsFile, lines.join("\n") + "\n");
};

for (const provider of ["deepseek", "openai"]) {
  test(`${provider}: exact reopen retains trial, original deadline, limits and settled ledger history`, () => {
    const f = fixture(provider); let limits, ledger;
    try {
      const context = createTaskBudgetContext(f.root, f.binding, startedAt);
      assert.equal(Object.isFrozen(context), true);
      assert.equal(context.runId, path.basename(f.root));
      assert.match(context.trialId, /^desktop-[a-f0-9-]{36}$/);
      assert.equal(context.deadline, startedAt + TASK_LIMITS.durationMs);
      assert.deepEqual(readFileSync(f.ledgerFile), f.knownLedger, "Creation does not modify existing ledger entries");
      let now = startedAt + 1;
      limits = new TaskLimits(f.limitsFile, () => now);
      limits.request(); limits.planBatch(["verified-tool"]); limits.tool("verified-tool"); limits.result("verified-tool", true); limits.request();
      ledger = f.openLedger();
      const reservation = ledger.reserve(context.trialId, 250_000); ledger.settle(reservation, 2_345);
      assert.equal(ledger.identity(), f.binding.ledgerIdentity, "Appending a reservation does not change ledger identity");
      const counts = limits.summary(), money = ledger.summary(), beforeRead = files(f.root), ledgerBefore = readFileSync(f.ledgerFile);
      assert.deepEqual(readTaskBudgetContext(f.root, f.binding), context, "Read-only identity inspection works while counters are held");
      assert.deepEqual(files(f.root), beforeRead, "Identity inspection does not alter an active limits lock");
      assert.deepEqual(readFileSync(f.ledgerFile), ledgerBefore);
      limits.close(); limits = undefined; ledger.close(); ledger = undefined;
      assert.deepEqual(readTaskBudgetContext(f.root, f.binding), context);
      now = startedAt + 60_000;
      limits = new TaskLimits(f.limitsFile, () => now); ledger = f.openLedger();
      assert.deepEqual(limits.summary(), counts);
      assert.deepEqual(limits.window(), { startedAt, deadline: context.deadline });
      assert.deepEqual(ledger.summary(), money);
      assert.equal(ledger.identity(), context.ledgerIdentity);
      assert.deepEqual(readFileSync(f.ledgerFile), ledgerBefore);
      limits.check();
      now = context.deadline;
      assert.throws(() => limits.check(), /TASK_TIME_LIMIT/, "Reopening cannot grant a new 180-second window");
      assert.equal(limits.summary().requests, 2);
      assert.equal(limits.summary().tools, 1);
    } finally { limits?.close(); ledger?.close(); f.run.cleanup(); }
  });

  for (const pending of [false, true]) {
    test(`${provider}: reopening ${pending ? "a pending tool and queued tool" : "an undelivered queued batch"} retains counts and unknown reservation`, () => {
      const f = fixture(provider); let limits, ledger;
      try {
        const context = createTaskBudgetContext(f.root, f.binding, startedAt);
        limits = new TaskLimits(f.limitsFile, () => startedAt + 10);
        limits.request(); limits.planBatch(["first", "second"]);
        if (pending) limits.tool("first");
        const counts = limits.summary();
        assert.equal(counts.requests, 1); assert.equal(counts.queued, pending ? 1 : 2); assert.equal(counts.pending, pending ? 1 : 0);
        ledger = f.openLedger(); const reservation = ledger.reserve(context.trialId, 250_000);
        const ledgerBefore = readFileSync(f.ledgerFile);
        limits.close(); limits = undefined; ledger.close(); ledger = undefined;
        const beforeRead = files(f.root);
        assert.deepEqual(readTaskBudgetContext(f.root, f.binding), context);
        assert.deepEqual(files(f.root), beforeRead);
        limits = new TaskLimits(f.limitsFile, () => startedAt + 20); ledger = f.openLedger();
        assert.deepEqual(limits.summary(), counts);
        assert.deepEqual(limits.window(), { startedAt, deadline: context.deadline });
        assert.deepEqual(ledger.pendingRequests(), [{ id: reservation, maxMicros: 250_000 }]);
        assert.equal(ledger.summary().committedMicros, 251_250);
        assert.throws(() => ledger.reserve(context.trialId, 1), /BUDGET_PENDING_RECONCILIATION/);
        assert.throws(() => limits.check(), pending ? /TASK_TOOL_RESULT_UNKNOWN/ : /TASK_BATCH_RECONCILE/);
        assert.equal(limits.summary().requests, counts.requests);
        assert.equal(limits.summary().queued, counts.queued);
        assert.equal(limits.summary().pending, counts.pending);
        assert.deepEqual(readFileSync(f.ledgerFile), ledgerBefore, "Reopening never settles or releases an unknown charge");
      } finally { limits?.close(); ledger?.close(); f.run.cleanup(); }
    });
  }

  test(`${provider}: replacing the ledger at the same path refuses the old task binding and preserves the old ledger`, () => {
    const f = fixture(provider); let ledger;
    try {
      const context = createTaskBudgetContext(f.root, f.binding, startedAt);
      ledger = f.openLedger(); assert.equal(ledger.identity(), context.ledgerIdentity); ledger.close(); ledger = undefined;
      // Keep the old file alive so this tests a different file identity, not a
      // filesystem's chance of immediately reusing a deleted file identifier.
      const archived = path.join(f.run.root, "previous-usage.jsonl");
      assert.equal(path.dirname(f.ledgerFile), f.run.root); assert.equal(path.dirname(archived), f.run.root);
      renameSync(f.ledgerFile, archived);
      BudgetLedger.initialize(f.ledgerFile, P1_LIMITS, f.scope, f.profile.currency);
      ledger = f.openLedger(); const identity = ledger.identity();
      assert.notEqual(identity, context.ledgerIdentity);
      const replacementBefore = readFileSync(f.ledgerFile), contextBefore = files(f.root);
      assert.throws(() => readTaskBudgetContext(f.root, { ...f.binding, ledgerIdentity: identity }), /TASK_BUDGET_CONTEXT_MISMATCH/);
      assert.deepEqual(files(f.root), contextBefore);
      assert.deepEqual(readFileSync(f.ledgerFile), replacementBefore);
      assert.deepEqual(readFileSync(archived), f.knownLedger);
      ledger.close(); ledger = undefined;
      ledger = new BudgetLedger(archived, f.scope, f.profile.currency);
      assert.equal(ledger.summary().estimatedMicros, 1_250); assert.equal(ledger.summary().requests, 1);
    } finally { ledger?.close(); f.run.cleanup(); }
  });
}

test("different task, chat, project, lock, provider or ledger binding cannot adopt a saved context", () => {
  const f = fixture();
  try {
    createTaskBudgetContext(f.root, f.binding, startedAt);
    const before = files(f.root), openai = providerProfile("openai");
    const changes = [
      { taskId: randomUUID() }, { chatId: randomUUID() }, { projectId: randomUUID() },
      { projectLockId: hash("other-project") }, { ledgerIdentity: hash("other-ledger") },
      { provider: "openai", model: openai.id, currency: openai.currency },
    ];
    for (const change of changes) assert.throws(() => readTaskBudgetContext(f.root, { ...f.binding, ...change }), /TASK_BUDGET_CONTEXT_MISMATCH/);
    for (const change of [{ model: openai.id }, { currency: "USD" }, { provider: "unknown" }, { ledgerIdentity: f.ledgerFile }]) {
      assert.throws(() => readTaskBudgetContext(f.root, { ...f.binding, ...change }), /TASK_BUDGET_CONTEXT_INVALID/);
    }
    assert.deepEqual(files(f.root), before); assert.deepEqual(readFileSync(f.ledgerFile), f.knownLedger);
  } finally { f.run.cleanup(); }
});

test("copying the metadata and counter log into another run root does not authorize that run", () => {
  const f = fixture();
  try {
    createTaskBudgetContext(f.root, f.binding, startedAt);
    const foreign = path.join(f.run.root, randomUUID()); mkdirSync(foreign);
    for (const name of [TASK_BUDGET_CONTEXT_FILE, TASK_LIMITS_FILE]) writeFileSync(path.join(foreign, name), readFileSync(path.join(f.root, name)));
    const originalBefore = files(f.root), foreignBefore = files(foreign);
    assert.throws(() => readTaskBudgetContext(foreign, f.binding), /TASK_BUDGET_CONTEXT_INVALID/);
    assert.throws(() => readTaskBudgetContext(path.relative(process.cwd(), f.root), f.binding), /TASK_BUDGET_CONTEXT_INVALID/);
    assert.deepEqual(files(f.root), originalBefore); assert.deepEqual(files(foreign), foreignBefore);
    assert.deepEqual(readFileSync(f.ledgerFile), f.knownLedger);
  } finally { f.run.cleanup(); }
});

const corruptions = [
  ["missing metadata", f => unlinkSync(f.contextFile)],
  ["truncated metadata", f => writeFileSync(f.contextFile, '{"version":')],
  ["metadata without durable record terminator", f => writeFileSync(f.contextFile, JSON.stringify(contextValue(f)))],
  ["unknown metadata field", f => writeContext(f, { ...contextValue(f), additional: true })],
  ["unsupported metadata version", f => writeContext(f, { ...contextValue(f), version: 2 })],
  ["a different syntactically valid trial", f => writeContext(f, { ...contextValue(f), trialId: `desktop-${randomUUID()}` })],
  ["an extended deadline", f => writeContext(f, { ...contextValue(f), deadline: contextValue(f).deadline + 1 })],
  ["an unsafe clock", f => writeContext(f, { ...contextValue(f), startedAt: Number.MAX_SAFE_INTEGER, deadline: Number.MAX_SAFE_INTEGER + TASK_LIMITS.durationMs })],
  ["missing limits", f => unlinkSync(f.limitsFile)],
  ["truncated limits event", f => writeFileSync(f.limitsFile, readFileSync(f.limitsFile, "utf8") + '{"type":')],
  ["a different limits start", f => rewriteHeader(f, header => ({ ...header, started: header.started + 1 }))],
  ["inflated limits", f => rewriteHeader(f, header => ({ ...header, limits: { ...header.limits, requests: 9 } }))],
];
for (const [name, corrupt] of corruptions) {
  test(`recovery refuses ${name}, retains all remaining evidence and cannot recreate a fresh budget`, () => {
    const f = fixture();
    try {
      createTaskBudgetContext(f.root, f.binding, startedAt); corrupt(f);
      const before = files(f.root);
      assert.throws(() => readTaskBudgetContext(f.root, f.binding), /TASK_BUDGET_CONTEXT_INVALID/);
      assert.deepEqual(files(f.root), before, "The read path never repairs or overwrites evidence");
      assert.throws(() => createTaskBudgetContext(f.root, f.binding, startedAt + 60_000), /TASK_BUDGET_CONTEXT_EXISTS/);
      assert.deepEqual(files(f.root), before, "Creating again cannot reset trial, deadline or counters");
      assert.deepEqual(readFileSync(f.ledgerFile), f.knownLedger);
    } finally { f.run.cleanup(); }
  });
}

for (const state of ["metadata", "limits", "lock", "complete"]) {
  test(`initial creation refuses an existing ${state} state without completing or replacing it`, () => {
    const f = fixture();
    try {
      if (state === "metadata") writeFileSync(f.contextFile, "{");
      if (state === "limits") TaskLimits.create(f.limitsFile, startedAt);
      if (state === "lock") writeFileSync(f.limitsFile + ".lock", "existing-owner");
      if (state === "complete") createTaskBudgetContext(f.root, f.binding, startedAt);
      const before = files(f.root);
      assert.throws(() => createTaskBudgetContext(f.root, f.binding, startedAt + 1), /TASK_BUDGET_CONTEXT_EXISTS/);
      assert.deepEqual(files(f.root), before); assert.deepEqual(readFileSync(f.ledgerFile), f.knownLedger);
    } finally { f.run.cleanup(); }
  });
}

test("reading an empty run directory does not create metadata, limits or a replacement ledger", () => {
  const f = fixture();
  try {
    assert.throws(() => readTaskBudgetContext(f.root, f.binding), /TASK_BUDGET_CONTEXT_INVALID/);
    assert.deepEqual(readdirSync(f.root), []);
    assert.equal(existsSync(f.contextFile), false); assert.equal(existsSync(f.limitsFile), false);
    assert.deepEqual(readFileSync(f.ledgerFile), f.knownLedger);
  } finally { f.run.cleanup(); }
});
