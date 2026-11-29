import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { validationShell } from "../dist/validation/test-runtime.js";
import { contentHash, WindowsFileGuard } from "../dist/validation/windows-file-guard.js";
import { prepareReviewWorkspace } from "../dist/validation/review-workspace.js";
import { acquireProjectWriteLock } from "../dist/validation/project-write-lock.js";
import { snapshot } from "../dist/validation/fixtures.js";
import { ProjectUndo } from "../dist/src/main/storage/project-undo.js";

const native = { skip: process.platform !== "win32" || !existsSync(validationShell), timeout: 120_000 };
const scopeRelative = "packages/a", changed = `${scopeRelative}/a-change.txt`, deleted = `${scopeRelative}/b-empty.txt`, added = `${scopeRelative}/c-added.txt`;
const approved = Buffer.from("approved scoped change\n"), created = Buffer.from("created only in A\n");
const canonical = value => realpathSync.native(value).replace(/^\\\\\?\\/, "");

function fixture() {
  const run = createRunDirectory("workspace undo native 中文"), original = path.join(run.root, "original project"), data = path.join(run.root, "desktop"), reviews = path.join(data, "reviews");
  mkdirSync(original); mkdirSync(data); mkdirSync(reviews);
  const files = {
    "package.json": JSON.stringify({ name: "workspace-undo-fixture", private: true, workspaces: ["packages/*"] }), "root.txt": "root stays unchanged\n",
    "packages/a/package.json": JSON.stringify({ name: "@undo-fixture/a", private: true }),
    [changed]: Buffer.from("\ufefforiginal line\r\nsecond original line\r\n"), [deleted]: Buffer.alloc(0),
    "packages/a/keep.txt": "unrelated A content\n", "packages/a/asset.bin": Buffer.from([0, 255, 128, 4]),
    "packages/b/package.json": JSON.stringify({ name: "@undo-fixture/b", private: true }), "packages/b/source.txt": "B stays unchanged\n",
    "packages/a2/package.json": JSON.stringify({ name: "@undo-fixture/a2", private: true }), "packages/a2/source.txt": "prefix sibling stays unchanged\n",
  };
  for (const [relative, bytes] of Object.entries(files)) {
    const file = path.join(original, relative); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, bytes);
  }
  const project = { id: randomUUID(), name: "synthetic workspace undo", path: original, files: [], excluded: 0 };
  const projectHash = contentHash(canonical(original).toLowerCase());
  return { ...run, original, data, reviews, project, guard: new WindowsFileGuard(validationShell, run.root),
    stateFile: path.join(data, "project-undo", projectHash, "state.json"), lockFile: path.join(reviews, `${projectHash}.lock`) };
}

function copyBytes(directory) {
  const entries = [];
  function visit(current) {
    for (const name of readdirSync(current).sort()) {
      const file = path.join(current, name), info = lstatSync(file);
      assert.equal(info.isSymbolicLink(), false);
      if (info.isDirectory()) visit(file);
      else { assert.equal(info.isFile(), true); assert.equal(info.nlink, 1); entries.push([path.relative(directory, file), readFileSync(file)]); }
    }
  }
  visit(directory); return entries;
}
function seedReplacement(directory, entries) {
  assert.equal(existsSync(directory), false); mkdirSync(directory);
  for (const [relative, bytes] of entries) {
    const file = path.join(directory, relative); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, bytes);
  }
}
function moveGeneratedDirectory(f, source, destination) {
  const root = path.resolve(f.root), from = path.resolve(source), to = path.resolve(destination);
  assert.equal(canonical(root).toLowerCase(), root.toLowerCase());
  for (const value of [from, to]) {
    const relative = path.relative(root, value);
    assert.ok(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  }
  assert.equal(canonical(from).toLowerCase(), from.toLowerCase()); assert.equal(canonical(path.dirname(to)).toLowerCase(), path.dirname(to).toLowerCase());
  assert.equal(lstatSync(from).isDirectory(), true); assert.equal(lstatSync(from).isSymbolicLink(), false); assert.equal(existsSync(to), false);
  renameSync(from, to);
}
const readState = f => JSON.parse(readFileSync(f.stateFile, "utf8"));
function finishFixture(f, passed) { if (passed) f.cleanup(); else console.log("Retained workspace-undo-native fixture:", path.basename(f.root)); }

async function applyFixture(f, scoped = true) {
  const before = snapshot(f.original), undo = new ProjectUndo(f.data, f.guard);
  let task;
  try {
    task = await prepareReviewWorkspace(f.original, f.reviews, f.guard, scoped ? scopeRelative : undefined);
    writeFileSync(path.join(task.workspace, changed), approved); unlinkSync(path.join(task.workspace, deleted)); writeFileSync(path.join(task.workspace, added), created);
    const review = await task.seal(), rootIdentity = task.originalRootIdentity, writeScope = task.writeScope, taskId = path.basename(task.taskDirectory);
    assert.equal(scoped, writeScope !== undefined);
    const hooks = { rootIdentity, ...(writeScope ? { writeScope } : {}),
      begin: (change, contents) => {
        const token = undo.beginApplication(f.project, taskId, review.id, change, contents, rootIdentity, writeScope);
        const pending = readState(f);
        assert.equal(pending.version, scoped ? 2 : 1); assert.equal(pending.pending.type, "application");
        if (scoped) assert.deepEqual(pending.pending.writeScope, writeScope);
        else assert.equal(Object.hasOwn(pending.pending, "writeScope"), false);
        return token;
      }, finish: (token, outcome) => undo.finishApplication(f.project, token, outcome) };
    assert.deepEqual(review.changes.map(file => file.relative), [changed, deleted, added]);
    assert.deepEqual(await task.apply(review.id, [changed], undefined, hooks), [{ relative: changed, status: "applied" }]);
    const heldState = readFileSync(f.stateFile), heldLock = readFileSync(f.lockFile);
    assert.equal((await undo.preview(f.project)).status, "needs-reconcile", "The live review owns the original project's writer lock");
    assert.deepEqual(readFileSync(f.stateFile), heldState); assert.deepEqual(readFileSync(f.lockFile), heldLock);
    assert.deepEqual((await task.apply(review.id, [deleted, added], undefined, hooks)).map(item => item.status), ["applied", "applied"]);
    task.close(); task = undefined;
    const record = readState(f); assert.equal(record.version, scoped ? 2 : 1); assert.equal(record.pending, null);
    if (scoped) assert.deepEqual(record.receipt.writeScope, writeScope);
    else assert.equal(Object.hasOwn(record.receipt, "writeScope"), false);
    const after = { ...before, [changed]: contentHash(approved), [added]: contentHash(created) }; delete after[deleted];
    assert.deepEqual(snapshot(f.original), after); assert.equal(existsSync(f.lockFile), false);
    return { before, after, rootIdentity, writeScope, record, appliedA: copyBytes(path.join(f.original, scopeRelative)) };
  } finally { if (task) try { task.close(); } catch { /* Keep unknown state and its lock for inspection. */ } }
}

function delegateGuard(f, apply) {
  return { capture: root => f.guard.capture(root), captureScoped: (root, relative) => f.guard.captureScoped(root, relative), apply };
}
function assertReady(preview) {
  assert.equal(preview.status, "ready"); assert.match(preview.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(preview.files.map(file => [file.relative, file.action, file.status]), [
    [changed, "restore-modified", "ready"], [deleted, "recreate-deleted", "ready"], [added, "remove-created", "ready"],
  ]);
}

test("a scoped undo rejects a same-byte replacement A, then explicitly restores the returned original entity", native, async () => {
  const f = fixture(), held = path.join(f.root, "held applied A"), replacement = path.join(f.root, "held replacement A");
  let passed = false;
  try {
    const applied = await applyFixture(f), calls = [];
    const undo = new ProjectUndo(f.data, delegateGuard(f, (...args) => { calls.push(args); return f.guard.apply(...args); }));
    const first = await undo.preview(f.project); assertReady(first);
    const stateBefore = readFileSync(f.stateFile);
    moveGeneratedDirectory(f, path.join(f.original, scopeRelative), held); seedReplacement(path.join(f.original, scopeRelative), applied.appliedA);
    const changedScope = await f.guard.captureScoped(f.original, scopeRelative);
    assert.equal(changedScope.rootIdentity, applied.rootIdentity); assert.notEqual(changedScope.scope.identity, applied.writeScope.identity);
    assert.deepEqual(snapshot(f.original), applied.after, "The substitute contains the applied bytes, so byte conflicts cannot explain a refusal");
    const heldBefore = snapshot(held);
    assert.equal((await undo.preview(f.project)).status, "needs-reconcile");
    assert.equal((await undo.restore(f.project, first.revision)).status, "needs-reconcile");
    assert.deepEqual(readFileSync(f.stateFile), stateBefore); assert.equal(readState(f).pending, null); assert.equal(existsSync(f.lockFile), false); assert.equal(calls.length, 0);
    assert.deepEqual(snapshot(f.original), applied.after); assert.deepEqual(snapshot(held), heldBefore);

    moveGeneratedDirectory(f, path.join(f.original, scopeRelative), replacement); moveGeneratedDirectory(f, held, path.join(f.original, scopeRelative));
    const returned = await f.guard.captureScoped(f.original, scopeRelative); assert.equal(returned.rootIdentity, applied.rootIdentity); assert.deepEqual(returned.scope, applied.writeScope);
    const reopened = new ProjectUndo(f.data, delegateGuard(f, (...args) => { calls.push(args); return f.guard.apply(...args); }));
    const fresh = await reopened.preview(f.project); assertReady(fresh); assert.equal(calls.length, 0);
    const restored = await reopened.restore(f.project, fresh.revision);
    assert.equal(restored.status, "finished"); assert.deepEqual(restored.files.map(file => file.status), ["restored", "restored", "restored"]);
    assert.equal(calls.length, 3); for (const args of calls) { assert.equal(args[5], applied.rootIdentity); assert.deepEqual(args[6], applied.writeScope); }
    assert.deepEqual(snapshot(f.original), applied.before); assert.deepEqual(snapshot(replacement), heldBefore); assert.equal(existsSync(f.lockFile), false);
    passed = true;
  } finally { finishFixture(f, passed); }
});

test("a directory swap immediately before native undo apply stops remaining files without losing the scoped receipt", native, async () => {
  const f = fixture(), held = path.join(f.root, "held raced A"), replacement = path.join(f.root, "held race replacement A");
  let passed = false;
  try {
    const applied = await applyFixture(f), receiptBefore = structuredClone(readState(f).receipt), nativeOutcomes = [], calls = [];
    let armed = true;
    const guarded = delegateGuard(f, async (...args) => {
      calls.push(args); assert.equal(args[5], applied.rootIdentity); assert.deepEqual(args[6], applied.writeScope);
      assert.equal(args[4], undefined);
      const pending = readState(f).pending; assert.equal(pending.type, "restore"); assert.equal(pending.relative, args[1]);
      const heldLock = readFileSync(f.lockFile);
      let unexpectedLock;
      try { assert.throws(() => { unexpectedLock = acquireProjectWriteLock(f.reviews, f.original); }, { message: "PROJECT_LOCK_BUSY_RECONCILE_REQUIRED" }); }
      finally { unexpectedLock?.release(); }
      assert.deepEqual(readFileSync(f.lockFile), heldLock);
      // A one-shot test checkpoint before the REAL guard opens handles. All
      // captures, identities, arguments and native results remain genuine.
      if (armed) {
        assert.equal(args[1], changed);
        armed = false;
        moveGeneratedDirectory(f, path.join(f.original, scopeRelative), held); seedReplacement(path.join(f.original, scopeRelative), applied.appliedA);
      }
      const result = await f.guard.apply(...args); nativeOutcomes.push(result); return result;
    });
    const undo = new ProjectUndo(f.data, guarded), preview = await undo.preview(f.project); assertReady(preview);
    const result = await undo.restore(f.project, preview.revision);
    assert.equal(result.status, "needs-reconcile"); assert.equal(calls.length, 1, "Do not attempt the remaining two files after the scope identity changed");
    assert.deepEqual(nativeOutcomes, [{ status: "refused", code: "GUARD_SCOPE_CHANGED", mayHaveChanged: false }]);
    const afterRefusal = readState(f); assert.equal(afterRefusal.pending, null); assert.deepEqual(afterRefusal.receipt, receiptBefore);
    assert.equal(existsSync(f.lockFile), false, "Certified no-write scope refusal must release this operation's parent lock");
    assert.deepEqual(snapshot(f.original), applied.after); const heldBefore = snapshot(held); assert.deepEqual(heldBefore, snapshot(path.join(f.original, scopeRelative)));
    const changedScope = await f.guard.captureScoped(f.original, scopeRelative); assert.equal(changedScope.rootIdentity, applied.rootIdentity); assert.notEqual(changedScope.scope.identity, applied.writeScope.identity);
    const stateAfterRefusal = readFileSync(f.stateFile);
    assert.equal((await new ProjectUndo(f.data, f.guard).preview(f.project)).status, "needs-reconcile");
    assert.deepEqual(readFileSync(f.stateFile), stateAfterRefusal); assert.equal(calls.length, 1);

    moveGeneratedDirectory(f, path.join(f.original, scopeRelative), replacement); moveGeneratedDirectory(f, held, path.join(f.original, scopeRelative));
    const returned = await f.guard.captureScoped(f.original, scopeRelative); assert.deepEqual(returned.scope, applied.writeScope);
    const reopened = new ProjectUndo(f.data, f.guard), fresh = await reopened.preview(f.project); assertReady(fresh);
    const restored = await reopened.restore(f.project, fresh.revision);
    assert.equal(restored.status, "finished"); assert.deepEqual(restored.files.map(file => file.status), ["restored", "restored", "restored"]);
    assert.deepEqual(snapshot(f.original), applied.before); assert.deepEqual(snapshot(replacement), heldBefore); assert.equal(existsSync(f.lockFile), false);
    passed = true;
  } finally { finishFixture(f, passed); }
});

test("legacy unscoped receipt reads preserve their bytes and use the same parent lock before real restoration", native, async () => {
  const f = fixture(); let parentLock, passed = false;
  try {
    const applied = await applyFixture(f, false), current = readState(f);
    assert.equal(applied.writeScope, undefined); assert.equal(current.version, 1);
    assert.equal(Object.hasOwn(current.receipt, "writeScope"), false);
    const bytes = readFileSync(f.stateFile);
    const calls = [];
    const legacyGuard = { capture: root => f.guard.capture(root),
      captureScoped: () => { throw new Error("LEGACY_UNSCOPED_RECEIPT_MUST_NOT_INFER_A_SCOPE"); },
      apply: (...args) => { calls.push(args); assert.equal(args[5], applied.rootIdentity); assert.equal(args[6], undefined); return f.guard.apply(...args); } };
    const undo = new ProjectUndo(f.data, legacyGuard), preview = await undo.preview(f.project); assertReady(preview);
    assertReady(await new ProjectUndo(f.data, legacyGuard).preview(f.project)); assert.deepEqual(readFileSync(f.stateFile), bytes);
    parentLock = acquireProjectWriteLock(f.reviews, f.original); const lockBytes = readFileSync(f.lockFile);
    assert.equal((await undo.preview(f.project)).status, "needs-reconcile");
    await assert.rejects(undo.restore(f.project, preview.revision), { message: "PROJECT_LOCK_BUSY_RECONCILE_REQUIRED" });
    assert.deepEqual(readFileSync(f.stateFile), bytes); assert.deepEqual(readFileSync(f.lockFile), lockBytes);
    assert.deepEqual(snapshot(f.original), applied.after); assert.equal(calls.length, 0);
    parentLock.release(); parentLock = undefined;
    const fresh = await undo.preview(f.project); assertReady(fresh); assert.deepEqual(readFileSync(f.stateFile), bytes);
    const result = await undo.restore(f.project, fresh.revision);
    assert.equal(result.status, "finished"); assert.deepEqual(result.files.map(file => file.status), ["restored", "restored", "restored"]); assert.equal(calls.length, 3);
    assert.deepEqual(snapshot(f.original), applied.before); assert.equal(existsSync(f.lockFile), false);
    passed = true;
  } finally { parentLock?.release(); finishFixture(f, passed); }
});
