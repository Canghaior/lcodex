import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { contentHash } from "../dist/validation/windows-file-guard.js";
import { newChat } from "../dist/src/main/projects/projects.js";
import { parseProjectWorkspaces } from "../dist/src/main/projects/workspaces.js";
import { captureTaskConfig, createTaskConfig, verifyTaskConfigRecord } from "../dist/src/main/engine/task-config.js";
import { assertWorkspaceTaskBaseline } from "../dist/src/main/engine/workspace-task-evidence.js";
import { readCurrentTaskOutcome } from "../dist/src/main/engine/continuation-tail.js";
import { inspectTaskRecovery, reconcileTaskRecords } from "../dist/src/main/engine/recovery.js";

const rejected = { message: "TASK_CONFIG_RECONCILE_REQUIRED" };
const capturedFile = (relative, text) => ({ relative, kind: "text", base64: Buffer.from(text).toString("base64"), sha256: contentHash(text) });

function fixture({ version = 3, review = true, mismatch = false, outcome = true } = {}) {
  const run = createRunDirectory("workspace recovery evidence"), root = path.join(run.root, "data"), original = path.join(run.root, "project");
  mkdirSync(root); mkdirSync(original);
  const project = { id: randomUUID(), name: "synthetic", path: original, files: [], excluded: 0 };
  const chat = newChat(project.id); chat.mode = "write"; chat.execution = "reconcile";
  const chatRoot = path.join(root, "tasks", chat.id), turn = path.join(chatRoot, "turns", randomUUID()), taskId = randomUUID();
  const directory = path.join(root, "reviews", taskId), privateDir = path.join(directory, "private");
  mkdirSync(turn, { recursive: true }); mkdirSync(privateDir, { recursive: true }); mkdirSync(path.join(directory, "workspace"));
  const rootIdentity = "1".repeat(40), scope = { relative: "packages/a", identity: "2".repeat(40) };
  const files = [capturedFile("package.json", JSON.stringify({ name: "synthetic", workspaces: ["packages/a", "packages/b"] })),
    capturedFile("packages/a/package.json", JSON.stringify({ name: "fixture-a", scripts: { test: "node verify.mjs" } })),
    capturedFile("packages/b/package.json", JSON.stringify({ name: "fixture-b" })), capturedFile("packages/a/source.mjs", "before\n")];
  const source = parseProjectWorkspaces({ files, excluded: [], rootIdentity });
  assert.equal(source.status, "available");
  const choice = { sourceRevision: source.sourceRevision, rootIdentity, scope, name: "fixture-a" };
  const config = createTaskConfig(turn, captureTaskConfig(project, "write", { revision: "3".repeat(64), command: "node original-verification.mjs" },
    choice, version === 3 ? "4".repeat(64) : undefined));
  const task = { version: 2, chatId: chat.id, projectId: project.id, taskDirectory: directory, runRoot: turn,
    previousTurnId: null, mode: "write", state: "prepared", taskConfigSha256: config.sha256 };
  const put = (name, value) => {
    const bytes = typeof value === "string" ? value : JSON.stringify(value);
    writeFileSync(path.join(turn, name), bytes); writeFileSync(path.join(chatRoot, name), bytes);
  };
  put("task.json", task);
  writeFileSync(path.join(chatRoot, "attempt.json"), JSON.stringify({ version: 1, chatId: chat.id, projectId: project.id, runRoot: turn, phase: "preparing" }));
  const projectHash = contentHash(process.platform === "win32" ? original.toLowerCase() : original);
  const baseline = { version: 3, taskId, projectId: projectHash, rootIdentity, writeScope: { ...scope, ...(mismatch ? { identity: "5".repeat(40) } : {}) }, files, excluded: [] };
  const baselineFile = path.join(privateDir, "baseline.json");
  writeFileSync(baselineFile, JSON.stringify(baseline));
  let journal = JSON.stringify({ type: "created", taskId, projectId: projectHash, rootIdentity, writeScope: baseline.writeScope }) + "\n";
  if (review) {
    const changes = [{ relative: "packages/a/source.mjs", before: files.at(-1).sha256, after: contentHash("after\n"), kind: "modify" }];
    const id = contentHash(JSON.stringify({ taskId, changes, rootIdentity, writeScope: scope }));
    chat.reviewId = id; chat.changes = changes.map(change => ({ ...change, before: "before\n", after: "after\n", status: "pending" }));
    writeFileSync(path.join(privateDir, "frozen.json"), JSON.stringify({ id, files: [...files.slice(0, -1), capturedFile("packages/a/source.mjs", "after\n")] }));
    writeFileSync(path.join(privateDir, "review.json"), JSON.stringify({ id, changes, excluded: [], readOnlyAssets: ["packages/a/package.json"],
      readOnlyDirectories: [], verificationLocation: "isolated-copy", writeScope: scope }));
    journal += JSON.stringify({ type: "sealed", reviewId: id }) + "\n";
  }
  writeFileSync(path.join(privateDir, "apply.jsonl"), journal);
  const refreshSuspension = () => {
    const hashes = Object.fromEntries(["baseline.json", "frozen.json", "review.json", "apply.jsonl"].map(name => [name, contentHash(readFileSync(path.join(privateDir, name)))]));
    writeFileSync(path.join(privateDir, "suspended.json"), JSON.stringify({ version: 1, reviewId: chat.reviewId, hashes }));
  };
  if (review) refreshSuspension();
  let result;
  if (outcome) {
    if (review) {
      const identity = { threadId: randomUUID(), turnId: randomUUID() }; put("identity.json", identity);
      result = { status: "completed", ...identity, cleanExit: true, processesEnded: true, requests: 1, taskConfigSha256: config.sha256 };
    } else result = { status: "failed", started: false, threadId: null, turnId: null, cleanExit: true, processesEnded: true, requests: 0, taskConfigSha256: config.sha256 };
    put("outcome.json", result);
  }
  return { run, root, project, chat, chatRoot, turn, task, config, scope, baseline, baselineFile, privateDir, result, put, refreshSuspension };
}

test("a completed workspace task binds its own choice, baseline and recovery evidence without reading current settings", () => {
  const f = fixture();
  try {
    const proof = assertWorkspaceTaskBaseline(f.chatRoot, f.task, verifyTaskConfigRecord(f.turn, f.task, f.result));
    assert.deepEqual(proof.scope, f.scope); assert.equal(proof.sha256, contentHash(readFileSync(f.baselineFile)));
    assert.deepEqual(readCurrentTaskOutcome(f.chatRoot), f.result);
    const first = inspectTaskRecovery(f.root, f.chat, f.project).report;
    assert.equal(first.records, "verified"); assert.equal(first.nextAction, "reopen-review");
    mkdirSync(path.join(f.root, "projects"));
    writeFileSync(path.join(f.root, "projects", `${f.project.id}.workspace-choice.json`), "unrelated current selection is not task authority");
    const second = inspectTaskRecovery(f.root, f.chat, f.project).report;
    assert.equal(second.evidenceHash, first.evidenceHash); assert.equal(second.nextAction, "reopen-review");
    assert.deepEqual(readCurrentTaskOutcome(f.chatRoot), f.result);
  } finally { f.run.cleanup(); }
});

test("replacement child evidence or a stripped scope cannot reopen even with refreshed suspension hashes", () => {
  for (const mutation of [value => { value.writeScope.identity = "6".repeat(40); }, value => { value.version = 2; delete value.writeScope; }]) {
    const f = fixture();
    try {
      const before = inspectTaskRecovery(f.root, f.chat, f.project).report;
      mutation(f.baseline); writeFileSync(f.baselineFile, JSON.stringify(f.baseline)); f.refreshSuspension();
      assert.throws(() => assertWorkspaceTaskBaseline(f.chatRoot, f.task, f.config), rejected);
      assert.throws(() => readCurrentTaskOutcome(f.chatRoot), rejected);
      const after = inspectTaskRecovery(f.root, f.chat, f.project).report;
      assert.equal(after.records, "inconsistent"); assert.equal(after.nextAction, "keep-records"); assert.notEqual(after.evidenceHash, before.evidenceHash);
    } finally { f.run.cleanup(); }
  }
});

test("missing or changed configuration preserves all review evidence and cannot produce a recovery action", () => {
  for (const remove of [false, true]) {
    const f = fixture();
    try {
      const configFile = path.join(f.turn, "task-config.json"), before = readFileSync(f.baselineFile);
      if (remove) unlinkSync(configFile); else writeFileSync(configFile, f.config.bytes + "\n");
      assert.throws(() => readCurrentTaskOutcome(f.chatRoot), rejected);
      const report = inspectTaskRecovery(f.root, f.chat, f.project).report;
      assert.equal(report.records, "inconsistent"); assert.equal(report.nextAction, "keep-records");
      assert.deepEqual(readFileSync(f.baselineFile), before);
    } finally { f.run.cleanup(); }
  }
});

test("configuration changes during history verification invalidate the recovery recommendation", async () => {
  const f = fixture();
  try {
    let reads = 0;
    const report = await reconcileTaskRecords(f.root, f.chat, f.project, async () => {
      reads++; writeFileSync(path.join(f.turn, "task-config.json"), f.config.bytes + "\n"); return "completed";
    });
    assert.equal(reads, 1); assert.equal(report.records, "inconsistent"); assert.equal(report.nextAction, "keep-records");
    assert.ok(report.codes.includes("EVIDENCE_CHANGED"));
  } finally { f.run.cleanup(); }
});

test("v2 generic and v3 source refusals remain readable without making their mismatched captures executable", () => {
  for (const version of [2, 3]) {
    const f = fixture({ version, review: false, mismatch: true });
    try {
      assert.deepEqual(readCurrentTaskOutcome(f.chatRoot), f.result);
      const report = inspectTaskRecovery(f.root, f.chat, f.project).report;
      assert.equal(report.records, "verified"); assert.equal(report.processes, "recorded-not-started"); assert.equal(report.nextAction, "keep-records");
      assert.throws(() => assertWorkspaceTaskBaseline(f.chatRoot, f.task, f.config), rejected);
    } finally { f.run.cleanup(); }
  }
});

test("an incomplete startup missing its baseline stays missing and cannot be reopened or abandoned", () => {
  const f = fixture({ review: false, outcome: false });
  try {
    const prepared = inspectTaskRecovery(f.root, f.chat, f.project);
    assert.equal(prepared.report.processes, "proven-not-started"); assert.ok(prepared.unstarted);
    unlinkSync(f.baselineFile);
    const partial = inspectTaskRecovery(f.root, f.chat, f.project);
    assert.equal(partial.report.records, "missing"); assert.equal(partial.report.processes, "unknown");
    assert.equal(partial.report.nextAction, "keep-records"); assert.equal(partial.unstarted, undefined);
  } finally { f.run.cleanup(); }
});
