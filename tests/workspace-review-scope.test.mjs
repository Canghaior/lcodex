import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { validationShell } from "../dist/validation/test-runtime.js";
import { contentHash, WindowsFileGuard } from "../dist/validation/windows-file-guard.js";
import { prepareReviewWorkspace, restoreReviewWorkspace } from "../dist/validation/review-workspace.js";
import { snapshot } from "../dist/validation/fixtures.js";

const native = { skip: process.platform !== "win32" || !existsSync(validationShell), timeout: 120_000 };
const selected = "packages/a", target = `${selected}/source.txt`;
const candidate = Buffer.from("approved change only inside A\n");
const protectedManifests = [`${selected}/package.json`, `${selected}/package-lock.json`, `${selected}/npm-shrinkwrap.json`];
const evidenceNames = ["baseline.json", "frozen.json", "review.json", "apply.jsonl", "suspended.json"];
const canonical = value => realpathSync.native(value).replace(/^\\\\\?\\/, "");

function fixture() {
  const run = createRunDirectory("workspace review scope 中文"), original = path.join(run.root, "original project"), state = path.join(run.root, "reviews");
  const files = {
    "package.json": JSON.stringify({ name: "scope-review-fixture", private: true, workspaces: ["packages/*"] }),
    "package-lock.json": JSON.stringify({ name: "scope-review-fixture", lockfileVersion: 3, packages: {} }),
    "root.txt": "root remains unchanged\n",
    [target]: "original A source\r\n",
    [`${selected}/keep.txt`]: "unrelated A source\n",
    [`${selected}/package.json`]: JSON.stringify({ name: "@scope-review/a", private: true }),
    [`${selected}/package-lock.json`]: JSON.stringify({ name: "@scope-review/a", lockfileVersion: 3, packages: {} }),
    [`${selected}/npm-shrinkwrap.json`]: JSON.stringify({ name: "@scope-review/a", lockfileVersion: 3, packages: {} }),
    [`${selected}/asset.bin`]: Buffer.from([0, 255, 27, 128]),
    "packages/b/package.json": JSON.stringify({ name: "@scope-review/b", private: true }),
    "packages/b/source.txt": "B remains unchanged\n",
    "packages/a2/package.json": JSON.stringify({ name: "@scope-review/a2", private: true }),
    "packages/a2/source.txt": "prefix sibling remains unchanged\n",
  };
  mkdirSync(original); mkdirSync(state);
  function seed(onlyA = false) {
    for (const [relative, bytes] of Object.entries(files)) {
      if (onlyA && !relative.startsWith(`${selected}/`)) continue;
      const file = path.join(original, relative); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, bytes);
    }
  }
  seed();
  return { ...run, original, state, seedA: () => seed(true), guard: new WindowsFileGuard(validationShell, run.root) };
}

function moveGeneratedDirectory(f, source, destination) {
  const root = path.resolve(f.root), from = path.resolve(source), to = path.resolve(destination);
  assert.equal(canonical(root).toLowerCase(), root.toLowerCase());
  for (const targetPath of [from, to]) {
    const relative = path.relative(root, targetPath);
    assert.ok(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  }
  assert.equal(canonical(from).toLowerCase(), from.toLowerCase());
  assert.equal(canonical(path.dirname(to)).toLowerCase(), path.dirname(to).toLowerCase());
  assert.equal(lstatSync(from).isDirectory(), true); assert.equal(lstatSync(from).isSymbolicLink(), false); assert.equal(existsSync(to), false);
  renameSync(from, to);
}

const privateRoot = taskDirectory => path.join(taskDirectory, "private");
const readEvidence = taskDirectory => Object.fromEntries(evidenceNames.map(name => [name, readFileSync(path.join(privateRoot(taskDirectory), name))]));
function assertEvidence(taskDirectory, expected) {
  for (const [name, bytes] of Object.entries(expected)) assert.deepEqual(readFileSync(path.join(privateRoot(taskDirectory), name)), bytes, name);
}
function lockFile(f, baseline) { return path.join(f.state, `${baseline.projectId}.lock`); }
function assertRejectedHandoff(f, taskDirectory, reviewId, rootIdentity, scope, expected, code = "REVIEW_SCOPE_CHANGED") {
  const baseline = JSON.parse(expected["baseline.json"]);
  assert.throws(() => restoreReviewWorkspace(f.original, f.state, taskDirectory, reviewId, f.guard, rootIdentity, scope), { message: code });
  assertEvidence(taskDirectory, expected);
  assert.equal(existsSync(lockFile(f, baseline)), false, "A refused reopen must not acquire ownership or consume the handoff");
}
function closeKnown(task) {
  if (task) try { task.close(); } catch { /* Retain unresolved state and any lock in this synthetic fixture. */ }
}
function finishFixture(f, passed) {
  if (passed) f.cleanup(); else console.log("Retained workspace-review-scope fixture:", path.basename(f.root));
}

test("scoped v3 review requires both original entities, preserves a refused handoff, and applies only after A returns", native, async () => {
  const f = fixture(), held = path.join(f.root, "held original A"), replacement = path.join(f.root, "held replacement A");
  let task, reopened, passed = false;
  try {
    const before = snapshot(f.original), captured = await f.guard.captureScoped(f.original, selected);
    assert.match(captured.rootIdentity, /^[a-f0-9]{40}$/); assert.equal(captured.scope.relative, selected); assert.match(captured.scope.identity, /^[a-f0-9]{40}$/);
    task = await prepareReviewWorkspace(f.original, f.state, f.guard, selected);
    assert.equal(task.originalRootIdentity, captured.rootIdentity); assert.deepEqual(task.writeScope, captured.scope);
    const baselineFile = path.join(privateRoot(task.taskDirectory), "baseline.json"), baseline = JSON.parse(readFileSync(baselineFile, "utf8"));
    assert.equal(baseline.version, 3); assert.equal(baseline.rootIdentity, captured.rootIdentity); assert.deepEqual(baseline.writeScope, captured.scope);
    assert.deepEqual(JSON.parse(task.journal().split("\n")[0]).writeScope, captured.scope);
    for (const relative of protectedManifests) assert.ok(task.readOnlyAssets.includes(relative));
    writeFileSync(path.join(task.workspace, target), candidate);
    const review = await task.seal(), taskDirectory = task.taskDirectory;
    assert.deepEqual(review.writeScope, captured.scope);
    assert.deepEqual(review.changes, [{ relative: target, kind: "modify", before: before[target], after: contentHash(candidate) }]);
    for (const relative of protectedManifests) assert.ok(review.readOnlyAssets.includes(relative));
    assert.deepEqual(snapshot(f.original), before);
    task.suspend(); task = undefined;
    const evidence = readEvidence(taskDirectory);
    assert.equal(existsSync(lockFile(f, baseline)), false);
    const wrongIdentity = captured.scope.identity === "0".repeat(40) ? "1".repeat(40) : "0".repeat(40);
    const wrongRoot = captured.rootIdentity === "0".repeat(40) ? "1".repeat(40) : "0".repeat(40);
    for (const [rootIdentity, scope] of [
      [undefined, undefined], [captured.rootIdentity, undefined], [undefined, captured.scope],
      [wrongRoot, captured.scope], [captured.rootIdentity, { ...captured.scope, identity: wrongIdentity }],
      [captured.rootIdentity, { ...captured.scope, relative: "packages/b" }],
    ]) assertRejectedHandoff(f, taskDirectory, review.id, rootIdentity, scope, evidence);

    moveGeneratedDirectory(f, path.join(f.original, selected), held); f.seedA();
    const changed = await f.guard.captureScoped(f.original, selected);
    assert.equal(changed.rootIdentity, captured.rootIdentity); assert.equal(changed.scope.relative, selected); assert.notEqual(changed.scope.identity, captured.scope.identity);
    assert.deepEqual(snapshot(f.original), before); const heldBefore = snapshot(held);
    assertRejectedHandoff(f, taskDirectory, review.id, changed.rootIdentity, changed.scope, evidence);
    assert.deepEqual(snapshot(f.original), before); assert.deepEqual(snapshot(held), heldBefore);

    moveGeneratedDirectory(f, path.join(f.original, selected), replacement); moveGeneratedDirectory(f, held, path.join(f.original, selected));
    const returned = await f.guard.captureScoped(f.original, selected);
    assert.equal(returned.rootIdentity, captured.rootIdentity); assert.deepEqual(returned.scope, captured.scope);
    reopened = restoreReviewWorkspace(f.original, f.state, taskDirectory, review.id, f.guard, returned.rootIdentity, returned.scope);
    assert.equal(existsSync(path.join(privateRoot(taskDirectory), "suspended.json")), false);
    assert.deepEqual(reopened.writeScope, captured.scope); assert.deepEqual(reopened.review.writeScope, captured.scope);
    assert.deepEqual(await reopened.apply(review.id, [target]), [{ relative: target, status: "applied" }]);
    assert.deepEqual(snapshot(f.original), { ...before, [target]: contentHash(candidate) });
    assert.deepEqual(snapshot(replacement), heldBefore, "The same-byte replacement A must remain untouched");
    for (const name of ["baseline.json", "frozen.json", "review.json"]) assert.deepEqual(readFileSync(path.join(privateRoot(taskDirectory), name)), evidence[name]);
    reopened.close(); reopened = undefined; passed = true;
  } finally { closeKnown(reopened); closeKnown(task); finishFixture(f, passed); }
});

test("live scoped application refuses an identical replacement A without touching either entity or B", native, async () => {
  const f = fixture(), held = path.join(f.root, "held live original A");
  let task, passed = false;
  try {
    const before = snapshot(f.original), captured = await f.guard.captureScoped(f.original, selected);
    task = await prepareReviewWorkspace(f.original, f.state, f.guard, selected);
    writeFileSync(path.join(task.workspace, target), candidate);
    const review = await task.seal();
    moveGeneratedDirectory(f, path.join(f.original, selected), held); f.seedA();
    const changed = await f.guard.captureScoped(f.original, selected), heldBefore = snapshot(held);
    assert.equal(changed.rootIdentity, captured.rootIdentity); assert.notEqual(changed.scope.identity, captured.scope.identity);
    assert.deepEqual(snapshot(f.original), before);
    assert.deepEqual(await task.apply(review.id, [target]), [{ relative: target, status: "conflict", code: "GUARD_SCOPE_CHANGED" }]);
    assert.deepEqual(snapshot(f.original), before); assert.deepEqual(snapshot(held), heldBefore);
    const results = task.journal().trimEnd().split("\n").map(line => JSON.parse(line)).filter(record => record.type === "result");
    assert.deepEqual(results.map(record => [record.relative, record.status, record.code]), [[target, "conflict", "GUARD_SCOPE_CHANGED"]]);
    task.close(); task = undefined; passed = true;
  } finally { closeKnown(task); finishFixture(f, passed); }
});

for (const forbidden of ["root.txt", "packages/b/source.txt", "packages/a2/source.txt", ...protectedManifests]) {
  test(`scoped seal refuses a forged isolated proposal for ${forbidden}`, native, async () => {
    const f = fixture(); let task, passed = false;
    try {
      const before = snapshot(f.original);
      task = await prepareReviewWorkspace(f.original, f.state, f.guard, selected);
      const storage = privateRoot(task.taskDirectory), baseline = readFileSync(path.join(storage, "baseline.json")), journal = task.journal();
      // Simulate a corrupted isolated copy through the trusted test harness.
      // This deliberately does not claim that the engine can bypass MXC.
      writeFileSync(path.join(task.workspace, target), candidate);
      writeFileSync(path.join(task.workspace, forbidden), "FORGED_OUT_OF_SCOPE_CHANGE\n");
      await assert.rejects(task.seal(), { message: "REVIEW_SCOPE_UNSUPPORTED" });
      assert.equal(existsSync(path.join(storage, "frozen.json")), false); assert.equal(existsSync(path.join(storage, "review.json")), false);
      assert.deepEqual(readFileSync(path.join(storage, "baseline.json")), baseline); assert.equal(task.journal(), journal);
      assert.deepEqual(snapshot(f.original), before);
      task.close(); task = undefined; passed = true;
    } finally { closeKnown(task); finishFixture(f, passed); }
  });
}

test("v3 scope mirrors and the required read-only list cannot be forged by recalculating suspension hashes", native, async () => {
  const f = fixture(); let task, reopened, passed = false;
  try {
    const before = snapshot(f.original), captured = await f.guard.captureScoped(f.original, selected);
    task = await prepareReviewWorkspace(f.original, f.state, f.guard, selected);
    writeFileSync(path.join(task.workspace, target), candidate);
    const review = await task.seal(), taskDirectory = task.taskDirectory;
    task.suspend(); task = undefined;
    const intact = readEvidence(taskDirectory), storage = privateRoot(taskDirectory);
    const otherIdentity = captured.scope.identity === "0".repeat(40) ? "1".repeat(40) : "0".repeat(40);
    const mutations = [
      { file: "baseline.json", change: value => { value.version = 2; } },
      { file: "baseline.json", change: value => { delete value.writeScope; } },
      { file: "baseline.json", change: value => { value.writeScope.identity = otherIdentity; } },
      { file: "review.json", change: value => { value.writeScope.relative = "packages/b"; } },
      { file: "review.json", change: value => { delete value.writeScope; } },
      { file: "apply.jsonl", change: value => { delete value[0].writeScope; } },
      { file: "apply.jsonl", change: value => { value[0].writeScope.identity = otherIdentity; } },
      { file: "review.json", change: value => {
        assert.ok(value.readOnlyAssets.includes(`${selected}/package.json`));
        value.readOnlyAssets = value.readOnlyAssets.filter(relative => relative !== `${selected}/package.json`);
      } },
      { file: "review.json", change: value => { value.readOnlyAssets.push(`${selected}/keep.txt`); } },
    ];
    for (const mutation of mutations) {
      for (const [name, bytes] of Object.entries(intact)) writeFileSync(path.join(storage, name), bytes);
      const jsonl = mutation.file.endsWith("jsonl");
      const value = jsonl ? intact[mutation.file].toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line)) : JSON.parse(intact[mutation.file]);
      mutation.change(value);
      const bytes = jsonl ? value.map(item => JSON.stringify(item)).join("\n") + "\n" : JSON.stringify(value);
      const suspension = JSON.parse(intact["suspended.json"]); suspension.hashes[mutation.file] = contentHash(bytes);
      writeFileSync(path.join(storage, mutation.file), bytes); writeFileSync(path.join(storage, "suspended.json"), JSON.stringify(suspension));
      const tampered = readEvidence(taskDirectory);
      assertRejectedHandoff(f, taskDirectory, review.id, captured.rootIdentity, captured.scope, tampered, "REVIEW_CONTENT_CHANGED");
      assert.deepEqual(snapshot(f.original), before);
    }
    for (const [name, bytes] of Object.entries(intact)) writeFileSync(path.join(storage, name), bytes);
    reopened = restoreReviewWorkspace(f.original, f.state, taskDirectory, review.id, f.guard, captured.rootIdentity, captured.scope);
    assert.deepEqual(await reopened.apply(review.id, [target]), [{ relative: target, status: "applied" }]);
    assert.deepEqual(snapshot(f.original), { ...before, [target]: contentHash(candidate) });
    assert.deepEqual(readFileSync(path.join(storage, "baseline.json")), intact["baseline.json"], "A valid v3 baseline is read without rewriting its evidence");
    reopened.close(); reopened = undefined; passed = true;
  } finally { closeKnown(reopened); closeKnown(task); finishFixture(f, passed); }
});
