import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { inspectTaskRecovery, reconcileTaskRecords, saveRecoveryReport, readRecoveryReport, deleteRecoveryReport, abandonUnstartedTask } from "../dist/src/main/engine/recovery.js";
import { newChat } from "../dist/src/main/projects/projects.js";
import { providerProfile } from "../dist/src/shared/providers.js";
import { validCommand } from "../dist/src/shared/contracts.js";
import { contentHash } from "../dist/validation/windows-file-guard.js";
import { restoreReviewWorkspace } from "../dist/validation/review-workspace.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";

function fixture({ modern = false, legacyRoot = false } = {}) {
  const run = createRunDirectory("recovery synthetic"), root = path.join(run.root, "data"), original = path.join(run.root, "project");
  mkdirSync(root); mkdirSync(original);
  const project = { id: randomUUID(), name: "synthetic", path: original, files: ["keep.txt"], excluded: 0 }, chat = newChat(project.id);
  chat.execution = "reconcile"; chat.error = "TASK_RECONCILE_REQUIRED";
  const chatRoot = path.join(root, "tasks", chat.id), turn = legacyRoot ? chatRoot : path.join(chatRoot, "turns", randomUUID());
  const taskId = randomUUID(), review = path.join(root, "reviews", taskId), canonical = realpathSync(original), projectHash = contentHash(process.platform === "win32" ? canonical.toLowerCase() : canonical);
  mkdirSync(turn, { recursive: true }); mkdirSync(path.join(review, "private"), { recursive: true }); mkdirSync(path.join(review, "workspace"));
  const task = { ...(modern ? { version: 2 } : {}), chatId: chat.id, projectId: project.id, taskDirectory: review, runRoot: turn, previousTurnId: null, mode: "read", state: "prepared" };
  const put = (name, value, location = "both") => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (location !== "latest") writeFileSync(path.join(turn, name), text);
    if (location !== "run" && turn !== chatRoot) writeFileSync(path.join(chatRoot, name), text);
  };
  put("task.json", task);
  if (modern) writeFileSync(path.join(chatRoot, "attempt.json"), JSON.stringify({ version: 1, chatId: chat.id, projectId: project.id, runRoot: turn, phase: "preparing" }));
  const journal = JSON.stringify({ type: "created", taskId, projectId: projectHash }) + "\n";
  writeFileSync(path.join(review, "private/baseline.json"), JSON.stringify({ taskId, projectId: projectHash, files: [], excluded: [] }));
  writeFileSync(path.join(review, "private/apply.jsonl"), journal);
  const stopped = spawnSync(process.execPath, ["-e", ""], { windowsHide: true }); assert.equal(stopped.status, 0);
  const lock = path.join(root, "reviews", projectHash + ".lock"), lockData = { version: 1, projectId: projectHash, pid: stopped.pid, token: randomUUID(), ownerTaskId: taskId };
  writeFileSync(lock, JSON.stringify(lockData));
  writeFileSync(path.join(original, "keep.txt"), "ORIGINAL_UNCHANGED");
  writeFileSync(path.join(root, "deepseek.bin"), "SYNTHETIC_PROTECTED_KEY");
  writeFileSync(path.join(root, "budget.jsonl"), "SYNTHETIC_PERSISTENT_BUDGET");
  const protectedFiles = [path.join(original, "keep.txt"), path.join(root, "deepseek.bin"), path.join(root, "budget.jsonl")];
  const initial = protectedFiles.map(file => readFileSync(file));
  const protectedUnchanged = () => protectedFiles.forEach((file, i) => assert.deepEqual(readFileSync(file), initial[i]));
  const ended = (status = "completed") => {
    const identity = { threadId: randomUUID(), turnId: randomUUID() };
    put("identity.json", identity); put("outcome.json", { status, ...identity, cleanExit: true, processesEnded: true, requests: 1 });
    return identity;
  };
  return { run, root, project, chat, chatRoot, turn, taskId, task, review, projectHash, lock, lockData, journal, put, ended, protectedUnchanged };
}
const noHistory = async () => { assert.fail("Unproven records must not launch a history engine"); };

test("legacy missing outcome is persistent diagnosis only, never no-execution proof", async () => {
  const f = fixture();
  try {
    const lockBefore = readFileSync(f.lock), taskBefore = readFileSync(path.join(f.turn, "task.json"));
    const report = await reconcileTaskRecords(f.root, f.chat, f.project, noHistory);
    assert.equal(report.processes, "unknown"); assert.equal(report.nextAction, "keep-records"); assert.ok(report.codes.includes("OUTCOME_MISSING"));
    saveRecoveryReport(f.root, f.chat, report); assert.deepEqual(readRecoveryReport(f.root, structuredClone(f.chat)), report);
    assert.deepEqual(readFileSync(f.lock), lockBefore); assert.deepEqual(readFileSync(path.join(f.turn, "task.json")), taskBefore);
    assert.equal(existsSync(path.join(f.turn, "outcome.json")), false); assert.equal(f.chat.execution, "reconcile");
    f.protectedUnchanged(); deleteRecoveryReport(f.root, f.chat); assert.equal(readRecoveryReport(f.root, f.chat), null);
  } finally { f.run.cleanup(); }
});

test("verified legacy-root records request only exact read-only history, never release a lock", async () => {
  const f = fixture({ legacyRoot: true });
  try {
    const identity = f.ended(), before = readFileSync(f.lock); let reads = 0;
    const report = await reconcileTaskRecords(f.root, f.chat, f.project, async target => {
      reads++; assert.equal(target.root, f.chatRoot); assert.equal(target.threadId, identity.threadId); assert.equal(target.turnId, identity.turnId); return "completed";
    });
    assert.equal(reads, 1); assert.equal(report.history, "completed"); assert.equal(report.nextAction, "keep-records", "Old root layout is inspectable, not accepted by the current abandonment entry");
    assert.deepEqual(readFileSync(f.lock), before); assert.equal(f.chat.execution, "reconcile"); f.protectedUnchanged();
  } finally { f.run.cleanup(); }
});

test("saved PID presence or reuse never proves that an old engine has exited", async () => {
  const f = fixture();
  try {
    f.ended(); writeFileSync(f.lock, JSON.stringify({ ...f.lockData, pid: process.pid }));
    const report = inspectTaskRecovery(f.root, f.chat, f.project).report;
    assert.equal(report.activity, "current-coordinator"); assert.equal(report.processes, "recorded-ended");
    assert.ok(report.codes.includes("LOCK_OWNER_UNVERIFIED")); assert.equal(existsSync(f.lock), true); f.protectedUnchanged();
  } finally { f.run.cleanup(); }
});

for (const variant of ["latest-outcome", "latest-identity", "truncated-outcome", "foreign-run", "foreign-review", "wrong-model", "launch-intent", "partial-launch-intent", "owner-present"]) {
  test(`unsafe/ambiguous prepared state is retained: ${variant}`, async () => {
    const f = fixture({ modern: true });
    try {
      if (variant === "latest-outcome") f.put("outcome.json", { status: "completed", requests: 0, cleanExit: true }, "latest");
      if (variant === "latest-identity") f.put("identity.json", { threadId: randomUUID(), turnId: randomUUID() }, "latest");
      if (variant === "truncated-outcome") f.put("outcome.json", '{"status":');
      if (variant === "foreign-run") f.put("task.json", { ...f.task, runRoot: path.join(f.run.root, "outside") });
      if (variant === "foreign-review") f.put("task.json", { ...f.task, taskDirectory: f.project.path });
      if (variant === "wrong-model") f.put("task.json", { ...f.task, provider: "openai", model: providerProfile("openai").id });
      if (variant === "launch-intent") writeFileSync(path.join(f.turn, "launch-intent.json"), JSON.stringify({ version: 1 }));
      if (variant === "partial-launch-intent") writeFileSync(path.join(f.turn, "launch-intent.json"), "{");
      if (variant === "owner-present") mkdirSync(path.join(f.turn, "owner-" + randomUUID()));
      const before = readFileSync(f.lock), report = await reconcileTaskRecords(f.root, f.chat, f.project, noHistory);
      assert.notEqual(report.processes, "proven-not-started"); assert.equal(report.nextAction, "keep-records");
      assert.equal(await abandonUnstartedTask(f.root, f.chat, f.project, { apply: async () => assert.fail("Must not touch a lock") }), false);
      assert.deepEqual(readFileSync(f.lock), before); f.protectedUnchanged();
    } finally { f.run.cleanup(); }
  });
}

test("v2 pre-launch crash can be explicitly abandoned through the existing lock guard", async () => {
  const f = fixture({ modern: true });
  try {
    const before = readFileSync(f.lock); let removals = 0;
    const report = await reconcileTaskRecords(f.root, f.chat, f.project, noHistory);
    assert.equal(report.processes, "proven-not-started"); assert.equal(report.nextAction, "abandon-isolated"); assert.deepEqual(readFileSync(f.lock), before);
    const guard = { apply: async (root, relative, hash, bytes) => {
      assert.equal(root, path.dirname(f.lock)); assert.equal(path.join(root, relative), f.lock); assert.equal(hash, contentHash(before)); assert.equal(bytes, null);
      assert.equal(JSON.parse(readFileSync(path.join(f.turn, "outcome.json"), "utf8")).started, false, "Disposition is durable before the lock can be removed");
      removals++; unlinkSync(f.lock); return { status: "applied" };
    } };
    assert.equal(await abandonUnstartedTask(f.root, f.chat, f.project, guard), true); assert.equal(removals, 1);
    const outcome = JSON.parse(readFileSync(path.join(f.turn, "outcome.json"), "utf8"));
    assert.equal(outcome.status, "stopped"); assert.equal(outcome.started, false); assert.equal(outcome.requests, 0); assert.equal(outcome.threadId, null);
    assert.equal(f.chat.execution, "reconcile", "Only the caller may publish stopped after all checks complete");
    assert.equal(await abandonUnstartedTask(f.root, f.chat, f.project, guard), true); assert.equal(removals, 1, "Repeated disposition does not remove a different lock");
    f.protectedUnchanged();
  } finally { f.run.cleanup(); }
});

test("interruption after disposition and journal close retains the lock and resumes exactly", async () => {
  const f = fixture({ modern: true });
  try {
    await assert.rejects(abandonUnstartedTask(f.root, f.chat, f.project, { apply: async () => { throw new Error("SYNTHETIC_INTERRUPTION"); } }), /SYNTHETIC_INTERRUPTION/);
    assert.equal(existsSync(f.lock), true); assert.equal(f.chat.execution, "reconcile");
    const outcomeBefore = readFileSync(path.join(f.turn, "outcome.json"));
    assert.equal(await abandonUnstartedTask(f.root, f.chat, f.project, { apply: async (root, relative, hash) => {
      const file = path.join(root, relative); assert.equal(contentHash(readFileSync(file)), hash); unlinkSync(file); return { status: "applied" };
    } }), true);
    assert.deepEqual(readFileSync(path.join(f.turn, "outcome.json")), outcomeBefore); f.protectedUnchanged();
  } finally { f.run.cleanup(); }
});

test("a run-only explicit pre-launch disposition resumes its mirror write without replay", async () => {
  const f = fixture({ modern: true });
  try {
    await assert.rejects(abandonUnstartedTask(f.root, f.chat, f.project, { apply: async () => { throw new Error("SYNTHETIC_INTERRUPTION"); } }));
    unlinkSync(path.join(f.chatRoot, "outcome.json"));
    assert.equal(inspectTaskRecovery(f.root, f.chat, f.project).report.processes, "proven-not-started");
    assert.equal(await abandonUnstartedTask(f.root, f.chat, f.project, { apply: async (root, relative, hash) => {
      const file = path.join(root, relative); assert.equal(contentHash(readFileSync(file)), hash); unlinkSync(file); return { status: "applied" };
    } }), true);
    assert.deepEqual(readFileSync(path.join(f.chatRoot, "outcome.json")), readFileSync(path.join(f.turn, "outcome.json"))); f.protectedUnchanged();
  } finally { f.run.cleanup(); }
});

test("a replaced review directory is refused without following its junction", async () => {
  const f = fixture({ modern: true }), alias = path.join(f.root, "reviews", randomUUID());
  try {
    symlinkSync(f.review, alias, "junction"); f.put("task.json", { ...f.task, taskDirectory: alias });
    const report = await reconcileTaskRecords(f.root, f.chat, f.project, noHistory);
    assert.equal(report.records, "inconsistent"); assert.ok(report.codes.includes("TASK_PATH_REFUSED")); assert.equal(existsSync(f.lock), true); f.protectedUnchanged();
  } finally { if (existsSync(alias)) unlinkSync(alias); f.run.cleanup(); }
});

test("pending review and original application records remain protected after history verification", async () => {
  const f = fixture();
  try {
    f.ended();
    const before = Buffer.from("ORIGINAL_UNCHANGED"), after = Buffer.from("RECOVERED_CANDIDATE");
    const changes = [{ relative: "keep.txt", before: contentHash(before), after: contentHash(after), kind: "modify" }];
    f.chat.reviewId = contentHash(JSON.stringify({ taskId: f.taskId, changes }));
    f.chat.changes = [{ ...changes[0], before: before.toString(), after: after.toString(), status: "pending" }];
    const file = bytes => ({ relative: "keep.txt", base64: bytes.toString("base64"), sha256: contentHash(bytes), kind: "text" });
    writeFileSync(path.join(f.review, "private/baseline.json"), JSON.stringify({ taskId: f.taskId, projectId: f.projectHash, files: [file(before)], excluded: [] }));
    writeFileSync(path.join(f.review, "private/frozen.json"), JSON.stringify({ id: f.chat.reviewId, files: [file(after)] }));
    writeFileSync(path.join(f.review, "private/review.json"), JSON.stringify({ id: f.chat.reviewId, changes, excluded: [], readOnlyAssets: [], readOnlyDirectories: [], verificationLocation: "isolated-copy" }));
    writeFileSync(path.join(f.review, "private/apply.jsonl"), f.journal + JSON.stringify({ type: "sealed", reviewId: f.chat.reviewId }) + "\n");
    const hashes = Object.fromEntries(["baseline.json", "frozen.json", "review.json", "apply.jsonl"].map(name => [name, contentHash(readFileSync(path.join(f.review, "private", name)))]));
    writeFileSync(path.join(f.review, "private/suspended.json"), JSON.stringify({ version: 1, reviewId: f.chat.reviewId, hashes }));
    unlinkSync(f.lock);
    const review = await reconcileTaskRecords(f.root, f.chat, f.project, async () => "completed");
    assert.equal(review.files, "review-pending"); assert.equal(review.nextAction, "reopen-review"); assert.equal(existsSync(f.lock), false);
    const reopened = restoreReviewWorkspace(f.project.path, path.join(f.root, "reviews"), f.review, f.chat.reviewId, {});
    assert.deepEqual(reopened.review.changes, changes); assert.equal(existsSync(f.lock), true); f.protectedUnchanged(); reopened.suspend();
    writeFileSync(path.join(f.review, "private/apply.jsonl"), readFileSync(path.join(f.review, "private/apply.jsonl"), "utf8") + JSON.stringify({ type: "intent", reviewId: f.chat.reviewId, relative: "keep.txt", before: "a".repeat(64), after: "b".repeat(64) }) + "\n");
    const uncertain = await reconcileTaskRecords(f.root, f.chat, f.project, async () => "completed");
    assert.equal(uncertain.files, "application-recorded"); assert.equal(uncertain.nextAction, "keep-records"); assert.equal(existsSync(f.lock), false); f.protectedUnchanged();
  } finally { f.run.cleanup(); }
});

test("history failure and changed evidence cannot grant a recovery recommendation", async () => {
  const f = fixture();
  try {
    f.ended();
    const failed = await reconcileTaskRecords(f.root, f.chat, f.project, async () => { throw new Error("SYNTHETIC_HISTORY_UNAVAILABLE"); });
    assert.equal(failed.history, "unavailable"); assert.equal(failed.nextAction, "keep-records");
    const changed = await reconcileTaskRecords(f.root, f.chat, f.project, async () => { f.put("identity.json", { threadId: randomUUID(), turnId: randomUUID() }); return "completed"; });
    assert.equal(changed.records, "inconsistent"); assert.ok(changed.codes.includes("EVIDENCE_CHANGED")); assert.equal(changed.nextAction, "keep-records");
    f.protectedUnchanged();
  } finally { f.run.cleanup(); }
});

test("recovery IPC and stored reports reject arbitrary targets and mismatched identity", () => {
  const f = fixture();
  try {
    assert.equal(validCommand({ type: "reconcile-task", chatId: f.chat.id }), true);
    assert.equal(validCommand({ type: "read-recovery", chatId: f.chat.id, root: f.project.path }), false);
    assert.equal(validCommand({ type: "reconcile-task", chatId: "../outside" }), false);
    const report = inspectTaskRecovery(f.root, f.chat, f.project).report;
    assert.throws(() => saveRecoveryReport(f.root, f.chat, { ...report, chatId: randomUUID() }), /RECOVERY_REPORT_INVALID/);
    saveRecoveryReport(f.root, f.chat, report);
    writeFileSync(path.join(f.root, "recovery", f.chat.id + ".json"), JSON.stringify({ ...report, codes: ["UNTRUSTED_RAW_TEXT"] }));
    assert.throws(() => readRecoveryReport(f.root, f.chat), /RECOVERY_REPORT_INVALID/); f.protectedUnchanged();
  } finally { f.run.cleanup(); }
});
