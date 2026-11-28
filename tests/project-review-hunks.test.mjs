import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { validationShell } from "../dist/validation/test-runtime.js";
import { contentHash, WindowsFileGuard } from "../dist/validation/windows-file-guard.js";
import { prepareReviewWorkspace, restoreReviewWorkspace } from "../dist/validation/review-workspace.js";
import { ProjectUndo } from "../dist/src/main/storage/project-undo.js";

const native = { skip: process.platform !== "win32" || !existsSync(validationShell), timeout: 90_000 };
const original = Buffer.from("\ufeffhead\r\n旧标题\r\nseparator\r\nsecond old line\nend"),
  proposal = Buffer.from("\ufeffhead\r\n新标题\r\nseparator\r\nsecond new line\nend"),
  part = Buffer.from("\ufeffhead\r\n新标题\r\nseparator\r\nsecond old line\nend");

test("Windows applies only chosen blocks, reopens the partial result, and undoes the bytes actually applied", native, async () => {
  const run = createRunDirectory("select review hunks 中文"), root = path.join(run.root, "original project"), data = path.join(run.root, "desktop"), reviews = path.join(data, "reviews");
  const project = { id: randomUUID(), name: "fixture", path: root, files: [], excluded: 0 };
  let passed = false;
  try {
    mkdirSync(root); mkdirSync(data); mkdirSync(reviews);
    const a = path.join(root, "a.txt"), b = path.join(root, "b.txt");
    writeFileSync(a, original); writeFileSync(b, "second file before\n");
    const guard = new WindowsFileGuard(validationShell, run.root), undo = new ProjectUndo(data, guard);
    const task = await prepareReviewWorkspace(root, reviews, guard);
    writeFileSync(path.join(task.workspace, "a.txt"), proposal); writeFileSync(path.join(task.workspace, "b.txt"), "second file after\n");
    const review = await task.seal(), plan = task.previewHunks(review.id, "a.txt"), journalBefore = task.journal();
    assert.equal(plan.hunks.length, 2);
    const rootIdentity = task.originalRootIdentity, taskId = path.basename(task.taskDirectory);
    const hooks = { rootIdentity, begin: (change, before) => undo.beginApplication(project, taskId, review.id, change, before, rootIdentity),
      finish: (token, result) => undo.finishApplication(project, token, result) };
    const selection = { relative: "a.txt", planId: plan.planId, hunks: [plan.hunks[0].id] };
    await assert.rejects(task.apply(review.id, ["a.txt"], undefined, hooks, { ...selection, planId: "1".repeat(64) }), /REVIEW_HUNKS_CHANGED/);
    assert.equal(task.journal(), journalBefore); assert.deepEqual(readFileSync(a), original);
    assert.deepEqual(await task.apply(review.id, ["a.txt"], undefined, hooks, selection), [{ relative: "a.txt", status: "applied", appliedHunks: { selected: 1, total: 2 } }]);
    assert.deepEqual(readFileSync(a), part); assert.equal(readFileSync(b, "utf8"), "second file before\n");
    const operation = task.journal().trimEnd().split("\n").map(line => JSON.parse(line)).find(record => record.type === "intent");
    assert.equal(operation.after, contentHash(part)); assert.equal(operation.selection.proposalAfter, contentHash(proposal));
    assert.deepEqual(operation.selection.hunks, selection.hunks);
    const privateDir = path.join(task.taskDirectory, "private"), recorded = path.join(privateDir, "apply.jsonl"), handoff = path.join(privateDir, "suspended.json");
    task.suspend();
    const intactJournal = readFileSync(recorded), intactHandoff = readFileSync(handoff);
    const tamperedJournal = intactJournal.toString("utf8").replace(contentHash(part), contentHash(proposal));
    const modifiedHandoff = JSON.parse(intactHandoff); modifiedHandoff.hashes["apply.jsonl"] = contentHash(tamperedJournal);
    writeFileSync(recorded, tamperedJournal); writeFileSync(handoff, JSON.stringify(modifiedHandoff));
    assert.throws(() => restoreReviewWorkspace(root, reviews, task.taskDirectory, review.id, guard, rootIdentity), /REVIEW_JOURNAL_INVALID/);
    assert.equal(existsSync(handoff), true); assert.deepEqual(readFileSync(a), part);
    writeFileSync(recorded, intactJournal); writeFileSync(handoff, intactHandoff);
    const restored = restoreReviewWorkspace(root, reviews, task.taskDirectory, review.id, guard, rootIdentity);
    assert.deepEqual(restored.outcomes, [{ relative: "a.txt", status: "applied", appliedHunks: { selected: 1, total: 2 } }]);
    await assert.rejects(restored.apply(review.id, ["a.txt"], undefined, hooks), /REVIEW_SELECTION_INVALID/);
    assert.deepEqual(await restored.apply(review.id, ["b.txt"], undefined, hooks), [{ relative: "b.txt", status: "applied" }]);
    restored.close();
    const snapshot = await undo.preview(project);
    assert.deepEqual(snapshot.files.map(file => file.status), ["ready", "ready"]);
    assert.deepEqual((await undo.restore(project, snapshot.revision)).files.map(file => file.status), ["restored", "restored"]);
    assert.deepEqual(readFileSync(a), original); assert.equal(readFileSync(b, "utf8"), "second file before\n");
    passed = true;
  } finally { if (passed) run.cleanup(); else console.log("Retained native hunk fixture:", path.basename(run.root)); }
});

test("a concurrent original file edit conflicts with a selected block and is never overwritten", native, async () => {
  const run = createRunDirectory("review hunk conflict 中文"), root = path.join(run.root, "original"), reviews = path.join(run.root, "reviews");
  let passed = false;
  try {
    mkdirSync(root); mkdirSync(reviews);
    const file = path.join(root, "two.txt"); writeFileSync(file, original);
    const guard = new WindowsFileGuard(validationShell, run.root), task = await prepareReviewWorkspace(root, reviews, guard);
    writeFileSync(path.join(task.workspace, "two.txt"), proposal);
    const review = await task.seal(), plan = task.previewHunks(review.id, "two.txt"), user = Buffer.concat([original, Buffer.from("\nuser edit\n")]);
    writeFileSync(file, user);
    const result = await task.apply(review.id, ["two.txt"], undefined, undefined, { relative: "two.txt", planId: plan.planId, hunks: [plan.hunks[0].id] });
    assert.deepEqual(result, [{ relative: "two.txt", status: "conflict" }]); assert.deepEqual(readFileSync(file), user);
    task.close(); passed = true;
  } finally { if (passed) run.cleanup(); else console.log("Retained hunk conflict fixture:", path.basename(run.root)); }
});
