import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { ProjectUndo } from "../dist/src/main/storage/project-undo.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { contentHash } from "../dist/validation/windows-file-guard.js";

const options = { skip: process.platform !== "win32" };
const rootIdentity = "1".repeat(40), scopeA = { relative: "packages/a", identity: "2".repeat(40) };
const scopeB = { relative: "packages/b", identity: "3".repeat(40) };
const before = Buffer.from("synthetic old bytes\n"), after = Buffer.from("synthetic applied bytes\n");
const change = relative => ({ relative, kind: "modify", before: contentHash(before), after: contentHash(after) });
const reconcile = { message: "PROJECT_UNDO_RECONCILE_REQUIRED" };

function fixture() {
  const run = createRunDirectory("workspace undo record"), root = path.join(run.root, "original"), data = path.join(run.root, "desktop");
  mkdirSync(root); mkdirSync(data);
  const project = { id: randomUUID(), path: root, name: "fixture", files: [], excluded: 0 };
  const guard = {
    capture() { assert.fail("This record exercise never inspects original files"); },
    captureScoped() { assert.fail("Malformed receipts never authorize a scoped capture"); },
    apply() { assert.fail("This record exercise never applies files"); },
  };
  const state = path.join(data, "project-undo", contentHash(realpathSync.native(root).toLowerCase()), "state.json");
  return { ...run, project, state, undo: new ProjectUndo(data, guard), read: () => JSON.parse(readFileSync(state, "utf8")) };
}

test("pending scoped application upgrades old receipts explicitly and never merges two scopes into one task", options, () => {
  const f = fixture(); let passed = false;
  try {
    const oldTask = randomUUID(), oldReview = "a".repeat(64), old = change("old.txt");
    const oldToken = f.undo.beginApplication(f.project, oldTask, oldReview, old, before, rootIdentity);
    f.undo.finishApplication(f.project, oldToken, { relative: old.relative, status: "applied" });
    const legacy = f.read(); assert.equal(legacy.version, 1); assert.equal(Object.hasOwn(legacy.receipt, "writeScope"), false);

    const task = randomUUID(), review = "b".repeat(64), proposed = change("packages/a/source.txt");
    const rejectedToken = f.undo.beginApplication(f.project, task, review, proposed, before, rootIdentity, scopeA);
    const pending = f.read(); assert.equal(pending.version, 2);
    assert.deepEqual(pending.receipt, { ...legacy.receipt, writeScope: null });
    assert.deepEqual(pending.pending.writeScope, scopeA);
    f.undo.finishApplication(f.project, rejectedToken, { relative: proposed.relative, status: "conflict" });
    assert.deepEqual(f.read().receipt, pending.receipt);
    assert.equal(f.read().pending, null);

    const scopedToken = f.undo.beginApplication(f.project, task, review, proposed, before, rootIdentity, scopeA);
    f.undo.finishApplication(f.project, scopedToken, { relative: proposed.relative, status: "applied" });
    const saved = readFileSync(f.state);
    assert.deepEqual(f.read().receipt.writeScope, scopeA);
    for (const [relative, scope] of [["packages/b/next.txt", scopeB], ["packages/a/next.txt", undefined],
      ["packages/a/package.json", scopeA], ["packages/a2/source.txt", scopeA]]) {
      assert.throws(() => f.undo.beginApplication(f.project, task, review, change(relative), before, rootIdentity, scope), reconcile);
      assert.deepEqual(readFileSync(f.state), saved);
    }
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("a v2 receipt or application with a removed scope is preserved and cannot use legacy authority", options, async () => {
  const f = fixture(); let passed = false;
  try {
    const task = randomUUID(), review = "c".repeat(64), proposed = change("packages/a/source.txt");
    const token = f.undo.beginApplication(f.project, task, review, proposed, before, rootIdentity, scopeA);
    const validPending = readFileSync(f.state);
    const incompletePending = f.read(); delete incompletePending.pending.writeScope;
    const pendingBytes = JSON.stringify(incompletePending) + "\n"; writeFileSync(f.state, pendingBytes);
    assert.equal((await f.undo.preview(f.project)).status, "needs-reconcile");
    assert.throws(() => f.undo.finishApplication(f.project, token, { relative: proposed.relative, status: "applied" }), reconcile);
    assert.equal(readFileSync(f.state, "utf8"), pendingBytes);

    writeFileSync(f.state, validPending);
    f.undo.finishApplication(f.project, token, { relative: proposed.relative, status: "applied" });
    const incompleteReceipt = f.read(); delete incompleteReceipt.receipt.writeScope;
    const receiptBytes = JSON.stringify(incompleteReceipt) + "\n"; writeFileSync(f.state, receiptBytes);
    assert.equal((await f.undo.preview(f.project)).status, "needs-reconcile");
    await assert.rejects(f.undo.restore(f.project, contentHash(receiptBytes)), reconcile);
    assert.equal(readFileSync(f.state, "utf8"), receiptBytes);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});
