import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { validationShell } from "../dist/validation/test-runtime.js";
import { contentHash, WindowsFileGuard } from "../dist/validation/windows-file-guard.js";
import { prepareReviewWorkspace } from "../dist/validation/review-workspace.js";
import { ProjectUndo } from "../dist/src/main/storage/project-undo.js";

const native = { skip: process.platform !== "win32" || !existsSync(validationShell), timeout: 90_000 };

test("the Windows guard refuses a different directory at the same path before replacing or creating files", native, async () => {
  const run = createRunDirectory("undo native root 中文"), project = path.join(run.root, "example project"), held = path.join(run.root, "old project");
  const relative = "match.txt", bytes = Buffer.from("identical synthetic content\r\n");
  try {
    mkdirSync(project); writeFileSync(path.join(project, relative), bytes);
    const guard = new WindowsFileGuard(validationShell, run.root);
    const identity = await guard.rootIdentity(project);
    assert.match(identity, /^[a-f0-9]{40}$/);
    assert.equal((await guard.capture(project)).rootIdentity, identity);
    renameSync(project, held);
    mkdirSync(project); writeFileSync(path.join(project, relative), bytes);
    const replacement = await guard.rootIdentity(project);
    assert.notEqual(replacement, identity);
    const noWrite = { status: "refused", code: "GUARD_ROOT_CHANGED", mayHaveChanged: false };
    assert.deepEqual(await guard.apply(project, relative, contentHash(bytes), Buffer.from("unwanted"), undefined, identity), noWrite);
    assert.deepEqual(await guard.apply(project, "new parent/new.txt", null, Buffer.from("unwanted"), undefined, identity), noWrite);
    assert.deepEqual(readFileSync(path.join(project, relative)), bytes);
    assert.deepEqual(readFileSync(path.join(held, relative)), bytes);
    assert.equal(existsSync(path.join(project, "new parent")), false);
    assert.deepEqual(await guard.apply(project, relative, contentHash(bytes), Buffer.from("allowed"), undefined, replacement), { status: "applied" });
    assert.equal(readFileSync(path.join(project, relative), "utf8"), "allowed");
  } finally { run.cleanup(); }
});

test("native receipts reverse additions, modifications and deletions while preserving later user edits", native, async () => {
  const run = createRunDirectory("undo receipt 中文"), root = path.join(run.root, "original project"), data = path.join(run.root, "desktop");
  const project = { id: randomUUID(), name: "synthetic undo", path: root, files: [], excluded: 0 };
  const change = path.join(root, "a-change.txt"), deleted = path.join(root, "b-empty.txt"), added = path.join(root, "c-added.txt");
  const original = Buffer.from("\ufefffirst line\r\nsecond line\r\n"), applied = Buffer.from("approved patch\n"), concurrent = Buffer.from("user changed after preview\n");
  let passed = false;
  try {
    mkdirSync(root); mkdirSync(data); mkdirSync(path.join(data, "reviews"));
    writeFileSync(change, original); writeFileSync(deleted, "");
    const guard = new WindowsFileGuard(validationShell, run.root), undo = new ProjectUndo(data, guard);
    const task = await prepareReviewWorkspace(root, path.join(data, "reviews"), guard);
    writeFileSync(path.join(task.workspace, "a-change.txt"), applied); unlinkSync(path.join(task.workspace, "b-empty.txt"));
    writeFileSync(path.join(task.workspace, "c-added.txt"), "created by reviewed patch\n");
    const sealed = await task.seal(), rootIdentity = await guard.rootIdentity(root), taskId = path.basename(task.taskDirectory);
    const hooks = { rootIdentity, begin: (file, before) => undo.beginApplication(project, taskId, sealed.id, file, before, rootIdentity),
      finish: (token, outcome) => undo.finishApplication(project, token, outcome) };
    const selected = sealed.changes.map(file => file.relative);
    assert.deepEqual((await task.apply(sealed.id, selected.slice(0, 1), undefined, hooks)).map(item => item.status), ["applied"]);
    assert.equal((await undo.preview(project)).status, "needs-reconcile", "The original project lock blocks undo while there is still a review in progress");
    assert.deepEqual((await task.apply(sealed.id, selected.slice(1), undefined, hooks)).map(item => item.status), ["applied", "applied"]);
    task.close();
    assert.deepEqual(readFileSync(change), applied); assert.equal(existsSync(deleted), false); assert.equal(existsSync(added), true);
    const reopened = new ProjectUndo(data, guard), firstPreview = await reopened.preview(project);
    assert.deepEqual(firstPreview.files.map(file => [file.action, file.status]), [["restore-modified", "ready"], ["recreate-deleted", "ready"], ["remove-created", "ready"]]);
    writeFileSync(change, concurrent);
    await assert.rejects(reopened.restore(project, firstPreview.revision), /PROJECT_UNDO_CHANGED/);
    assert.deepEqual(readFileSync(change), concurrent); assert.equal(existsSync(deleted), false); assert.equal(existsSync(added), true);
    const partial = await reopened.preview(project);
    const result = await reopened.restore(project, partial.revision);
    assert.equal(result.status, "finished");
    assert.deepEqual(result.files.map(file => file.status), ["conflict", "restored", "restored"]);
    assert.deepEqual(readFileSync(change), concurrent); assert.equal(readFileSync(deleted).length, 0); assert.equal(existsSync(added), false);
    const doneBefore = readFileSync(deleted);
    writeFileSync(change, applied);
    const remaining = await reopened.preview(project);
    assert.deepEqual(remaining.files.map(file => file.status), ["ready", "restored", "restored"]);
    const all = await reopened.restore(project, remaining.revision);
    assert.equal(all.status, "finished"); assert.deepEqual(all.files.map(file => file.status), ["restored", "restored", "restored"]);
    assert.deepEqual(readFileSync(change), original); assert.deepEqual(readFileSync(deleted), doneBefore); assert.equal(existsSync(added), false);
    passed = true;
  } finally {
    if (passed) run.cleanup(); else console.log("Retained native undo fixture:", path.basename(run.root));
  }
});
