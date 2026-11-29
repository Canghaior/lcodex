import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { captureTaskConfig, createTaskConfig, readOutcomeTaskConfig, taskVerificationCommand, TASK_CONFIG_FILE } from "../dist/src/main/engine/task-config.js";
import { assertWorkspaceExecutionSupported, parseProjectWorkspaces, workspaceTestCommand } from "../dist/src/main/projects/workspaces.js";
import { contentHash } from "../dist/validation/windows-file-guard.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";

const selectionRevision = "a".repeat(64), rootIdentity = "1".repeat(40);
const verification = { revision: "b".repeat(64), command: "old explicitly configured command" };
const command = "npm.cmd run test --workspace=./packages/a; exit $LASTEXITCODE";
const unsupported = /^Error: WORKSPACE_EXECUTION_UNSUPPORTED$/;
const reconcile = /^Error: TASK_CONFIG_RECONCILE_REQUIRED$/;
const project = () => ({ id: randomUUID(), path: path.resolve(".local/runs/synthetic workspace config original"), name: "synthetic", files: [], excluded: 0 });
const choice = (relative = "packages/a") => ({ sourceRevision: "c".repeat(64), rootIdentity, scope: { relative, identity: "2".repeat(40) }, name: "@sample/a" });
function captured(root = {}, selected = {}, sibling = {}, relative = "packages/a", excluded = []) {
  return { rootIdentity, excluded, files: Object.entries({
    "package.json": { name: "sample-root", private: true, workspaces: [relative, "other"], ...root },
    [`${relative}/package.json`]: { name: "@sample/a", scripts: { test: "node test.mjs" }, ...selected },
    "other/package.json": { name: "other", ...sibling },
  }).map(([relative, value]) => {
    const bytes = Buffer.from(JSON.stringify(value));
    return { relative, sha256: contentHash(bytes), base64: bytes.toString("base64"), kind: "text" };
  }) };
}

test("workspace execution requires a proven selected test and a dependency-free explicit npm workspace", () => {
  const source = captured({}, { scripts: { test: "node test.mjs", pretest: "do not execute this synthetic script" } });
  const before = structuredClone(source);
  assert.doesNotThrow(() => assertWorkspaceExecutionSupported(source, "packages/a"));
  assert.equal(workspaceTestCommand("packages/a"), command);
  assert.deepEqual(source, before);
  assert.doesNotThrow(() => assertWorkspaceExecutionSupported(captured({ dependencies: {} }, { devDependencies: {} }), "packages/a"));
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const sample of [captured({ [field]: { dep: "1.0.0" } }), captured({}, { [field]: { dep: "1.0.0" } }),
      captured({}, {}, { [field]: { dep: "https://synthetic.invalid/no-install.tgz" } })]) {
      assert.throws(() => assertWorkspaceExecutionSupported(sample, "packages/a"), unsupported);
    }
  }
  for (const sample of [captured({}, { scripts: {} }), captured({}, { scripts: { test: " \r\n\t" } }),
    captured({ workspaces: [] }), captured({ workspaces: ["packages/*"] }), captured({ packageManager: "yarn@4.0.0" }),
    captured({}, { packageManager: "pnpm@10.0.0" }), captured({}, { workspaces: [] }),
    captured({}, {}, {}, "packages/a", ["node_modules"]), captured({}, {}, {}, "packages/a", ["packages/a/node_modules"]),
    captured({}, {}, {}, "packages/a", ["other/NODE_MODULES"])]) {
    assert.throws(() => assertWorkspaceExecutionSupported(sample, "packages/a"), unsupported);
  }
  assert.throws(() => assertWorkspaceExecutionSupported(source, "other"), unsupported);
  assert.throws(() => assertWorkspaceExecutionSupported(source, "packages/missing"), unsupported);
  const broken = structuredClone(source); broken.files[1].sha256 = "0".repeat(64);
  assert.throws(() => assertWorkspaceExecutionSupported(broken, "packages/a"), unsupported);
  const ordinary = captured(); ordinary.files.shift();
  assert.throws(() => assertWorkspaceExecutionSupported(ordinary, "packages/a"), unsupported);
});

test("the execution command supports only bounded literal ASCII paths while read-only discovery remains wider", () => {
  for (const relative of ["packages/a", "Pkg_1/a.b-2", "single"]) {
    assert.doesNotThrow(() => assertWorkspaceExecutionSupported(captured({}, {}, {}, relative), relative));
    assert.equal(workspaceTestCommand(relative), `npm.cmd run test --workspace=./${relative}; exit $LASTEXITCODE`);
  }
  for (const relative of ["packages/space name", "packages/中文", "packages/a;b", "packages/a&b", "packages/a$b", "packages/a`b",
    "packages/a%b", "packages/a'b", "packages/a‘b", "packages/a’b", "packages/a‚b", "packages/a‛b"]) {
    const source = captured({}, {}, {}, relative);
    assert.equal(parseProjectWorkspaces(source).status, "available");
    assert.throws(() => workspaceTestCommand(relative), unsupported);
    assert.throws(() => assertWorkspaceExecutionSupported(source, relative), unsupported);
  }
  for (const relative of ["../outside", "C:/outside", "packages\\a", ".", "packages/a/", "node_modules/a", "packages/CON", "a".repeat(240)]) {
    assert.throws(() => workspaceTestCommand(relative), unsupported);
  }
});

test("v3 freezes the selected revision and actual command without changing v1/v2 capture semantics", () => {
  const selected = choice(), settings = { ...verification }, p = project();
  const v1 = captureTaskConfig(p, "write", settings), v2 = captureTaskConfig(p, "write", settings, selected);
  const v3 = captureTaskConfig(p, "write", settings, selected, selectionRevision);
  assert.equal(v1.version, 1); assert.equal(v2.version, 2); assert.equal(v3.version, 3);
  assert.equal(Object.hasOwn(v1, "workspaceChoice"), false); assert.equal(Object.hasOwn(v1, "workspaceExecution"), false);
  assert.equal(Object.hasOwn(v2, "workspaceExecution"), false);
  assert.equal(taskVerificationCommand(v1), settings.command); assert.equal(taskVerificationCommand(v2), settings.command);
  assert.equal(taskVerificationCommand(v3), command);
  assert.deepEqual(v3.workspaceExecution, { selectionRevision, command });
  assert.deepEqual(v3.verification, settings);
  selected.scope.relative = "other"; settings.command = "changed later";
  assert.equal(v3.workspaceChoice.scope.relative, "packages/a"); assert.equal(taskVerificationCommand(v3), command);
  assert.equal(v3.verification.command, verification.command); assert.equal(Object.isFrozen(v3.workspaceExecution), true);
  assert.equal(captureTaskConfig(p, "write", verification, choice("packages/中文")).version, 2);
  assert.throws(() => captureTaskConfig(p, "write", verification, choice("packages/中文"), selectionRevision), unsupported);
  assert.throws(() => captureTaskConfig(p, "read", verification, choice(), selectionRevision), reconcile);
  assert.throws(() => captureTaskConfig(p, "write", verification, undefined, selectionRevision), reconcile);
  for (const invalid of [null, "", "a".repeat(63), "a".repeat(64) + "\n", "A".repeat(64), "not-a-digest"]) {
    assert.throws(() => captureTaskConfig(p, "write", verification, choice(), invalid), reconcile);
  }
});

test("persisted v1/v2 bytes stay readable and v3 refuses changed command, missing binding or malformed execution metadata", () => {
  const run = createRunDirectory("workspace execution config"); let passed = false;
  try {
    const p = { ...project(), path: path.join(run.root, "synthetic original") };
    let next = 0;
    function record(snapshot, bytes = JSON.stringify(snapshot) + "\n") {
      const root = path.join(run.root, `record-${next++}`); mkdirSync(root);
      writeFileSync(path.join(root, TASK_CONFIG_FILE), bytes, { flag: "wx" });
      return { root, bytes, outcome: { taskConfigSha256: contentHash(bytes) } };
    }
    for (const value of [captureTaskConfig(p, "read", verification), captureTaskConfig(p, "write", verification, choice("packages/中文"))]) {
      const historical = { ...value, limits: { ...value.limits, tools: value.limits.tools + 1 } };
      const saved = record(historical, JSON.stringify(historical, null, 2) + "\r\n");
      const evidence = readOutcomeTaskConfig(saved.root, saved.outcome);
      assert.equal(evidence.bytes, saved.bytes); assert.deepEqual(evidence.snapshot, historical);
      assert.equal(readFileSync(path.join(saved.root, TASK_CONFIG_FILE), "utf8"), saved.bytes);
      assert.equal(taskVerificationCommand(evidence.snapshot), verification.command);
    }
    const value = captureTaskConfig(p, "write", verification, choice(), selectionRevision);
    const createdRoot = path.join(run.root, "created"); mkdirSync(createdRoot);
    const created = createTaskConfig(createdRoot, value), reopened = readOutcomeTaskConfig(createdRoot, { taskConfigSha256: created.sha256 });
    assert.deepEqual(reopened, created); assert.equal(taskVerificationCommand(reopened.snapshot), command);
    for (const outcome of [{}, { taskConfigSha256: "0".repeat(64) }, { taskConfigSha256: null }]) {
      assert.throws(() => readOutcomeTaskConfig(createdRoot, outcome), reconcile);
      assert.equal(readFileSync(path.join(createdRoot, TASK_CONFIG_FILE), "utf8"), created.bytes);
    }
    const missingExecution = structuredClone(value); delete missingExecution.workspaceExecution;
    const missingRevision = structuredClone(value); delete missingRevision.workspaceExecution.selectionRevision;
    const bad = [missingExecution, missingRevision, { ...value, workspaceExecution: null },
      { ...value, workspaceExecution: { ...value.workspaceExecution, command: command + "; unexpected" } },
      { ...value, workspaceExecution: { ...value.workspaceExecution, extra: true } },
      { ...value, workspaceExecution: { ...value.workspaceExecution, selectionRevision: "A".repeat(64) } },
      { ...value, workspaceChoice: choice("packages/b") }, { ...value, workspaceChoice: choice("packages/a;b") },
      { ...value, mode: "read" }, { ...value, version: 2 }, { ...value, version: 1 }];
    for (const candidate of bad) {
      // Recomputed outer SHA must not legitimize a noncanonical v3 command or schema.
      const saved = record(candidate);
      assert.throws(() => readOutcomeTaskConfig(saved.root, saved.outcome), reconcile);
      assert.equal(readFileSync(path.join(saved.root, TASK_CONFIG_FILE), "utf8"), saved.bytes);
    }
    passed = true;
  } finally { if (passed) run.cleanup(); }
});
