import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { validationShell } from "../dist/validation/test-runtime.js";
import { contentHash, WindowsFileGuard } from "../dist/validation/windows-file-guard.js";
import { prepareReviewWorkspace, restoreReviewWorkspace } from "../dist/validation/review-workspace.js";

const native = { skip: process.platform !== "win32" || !existsSync(validationShell), timeout: 120_000 };
const initial = Buffer.from("identical synthetic original\r\n");
const candidate = Buffer.from("approved synthetic change\n");
const canonical = value => realpathSync.native(value).replace(/^\\\\\?\\/, "");

function fixture() {
  const run = createRunDirectory("apply root identity 中文"), project = path.join(run.root, "original project"), state = path.join(run.root, "reviews");
  mkdirSync(state);
  const seed = () => {
    mkdirSync(project);
    writeFileSync(path.join(project, "match.txt"), initial);
    writeFileSync(path.join(project, "keep.txt"), "synthetic unrelated content\n");
  };
  seed();
  return { ...run, project, state, seed, guard: new WindowsFileGuard(validationShell, run.root) };
}

function hashes(directory) {
  return Object.fromEntries(readdirSync(directory).sort().map(name => {
    const file = path.join(directory, name), info = lstatSync(file);
    assert.equal(info.isSymbolicLink(), false); assert.equal(info.isFile(), true);
    return [name, contentHash(readFileSync(file))];
  }));
}

function moveOwnedDirectory(f, source, target) {
  const root = path.resolve(f.root), from = path.resolve(source), to = path.resolve(target);
  assert.equal(canonical(root).toLowerCase(), root.toLowerCase());
  assert.equal(path.dirname(from).toLowerCase(), root.toLowerCase());
  assert.equal(path.dirname(to).toLowerCase(), root.toLowerCase());
  assert.equal(canonical(from).toLowerCase(), from.toLowerCase());
  assert.equal(lstatSync(from).isDirectory(), true); assert.equal(lstatSync(from).isSymbolicLink(), false);
  assert.equal(existsSync(to), false);
  renameSync(from, to);
}

function retainOrClean(f, passed) {
  if (passed) f.cleanup();
  else console.log("Retained project-apply-root fixture:", path.basename(f.root));
}

test("ordinary live review application rejects a same-path identical replacement before modification or parent creation", native, async () => {
  const f = fixture(), held = path.join(f.root, "held original A");
  let task, passed = false;
  try {
    const before = hashes(f.project), originalId = await f.guard.rootIdentity(f.project);
    task = await prepareReviewWorkspace(f.project, f.state, f.guard);
    const baseline = JSON.parse(readFileSync(path.join(task.taskDirectory, "private", "baseline.json"), "utf8"));
    assert.equal(baseline.rootIdentity, originalId);
    writeFileSync(path.join(task.workspace, "match.txt"), candidate);
    mkdirSync(path.join(task.workspace, "new parent"));
    writeFileSync(path.join(task.workspace, "new parent", "new.txt"), "must never be created in B\n");
    const review = await task.seal();
    moveOwnedDirectory(f, f.project, held); f.seed();
    const replacementId = await f.guard.rootIdentity(f.project);
    assert.notEqual(replacementId, originalId);
    assert.deepEqual(hashes(f.project), before); assert.deepEqual(hashes(held), before);

    // Deliberately omit receipt hooks: ordinary review application itself must
    // bind to the captured directory entity, independently of the undo feature.
    assert.deepEqual(await task.apply(review.id, ["match.txt"]), [
      { relative: "match.txt", status: "conflict", code: "GUARD_ROOT_CHANGED" },
    ]);
    assert.deepEqual(await task.apply(review.id, ["new parent/new.txt"]), [
      { relative: "new parent/new.txt", status: "conflict", code: "GUARD_ROOT_CHANGED" },
    ]);
    assert.deepEqual(hashes(f.project), before); assert.deepEqual(hashes(held), before);
    assert.equal(existsSync(path.join(f.project, "new parent")), false);
    assert.equal(existsSync(path.join(held, "new parent")), false);
    const records = task.journal().trimEnd().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(records.filter(record => record.type === "result").map(record => [record.status, record.code]),
      [["conflict", "GUARD_ROOT_CHANGED"], ["conflict", "GUARD_ROOT_CHANGED"]]);
    task.close(); task = undefined;
    passed = true;
  } finally {
    if (task) { try { task.close(); } catch { /* Unknown state and its lock remain in the retained fixture. */ } }
    retainOrClean(f, passed);
  }
});

test("a replacement root cannot consume a suspended review and moving the original entity back permits application", native, async () => {
  const f = fixture(), held = path.join(f.root, "held original A"), replacement = path.join(f.root, "held replacement B");
  let task, reopened, passed = false;
  try {
    const before = hashes(f.project), originalId = await f.guard.rootIdentity(f.project);
    task = await prepareReviewWorkspace(f.project, f.state, f.guard);
    writeFileSync(path.join(task.workspace, "match.txt"), candidate);
    const review = await task.seal(), taskDirectory = task.taskDirectory;
    task.suspend(); task = undefined;
    const privateRoot = path.join(taskDirectory, "private"), suspensionFile = path.join(privateRoot, "suspended.json");
    const evidence = Object.fromEntries(["baseline.json", "frozen.json", "review.json", "apply.jsonl", "suspended.json"].map(name => [name, readFileSync(path.join(privateRoot, name))]));
    const baseline = JSON.parse(evidence["baseline.json"]), lockFile = path.join(f.state, `${baseline.projectId}.lock`);
    assert.equal(existsSync(lockFile), false);
    moveOwnedDirectory(f, f.project, held); f.seed();
    const replacementId = await f.guard.rootIdentity(f.project);
    assert.notEqual(replacementId, originalId);
    assert.deepEqual(hashes(f.project), before);
    assert.throws(() => restoreReviewWorkspace(f.project, f.state, taskDirectory, review.id, f.guard, replacementId),
      { message: "REVIEW_PROJECT_CHANGED" });
    assert.equal(existsSync(suspensionFile), true);
    for (const [name, bytes] of Object.entries(evidence)) assert.deepEqual(readFileSync(path.join(privateRoot, name)), bytes, name);
    assert.equal(existsSync(lockFile), false, "A rejected root is not a consumed handoff or a new review owner");
    assert.deepEqual(hashes(f.project), before); assert.deepEqual(hashes(held), before);

    moveOwnedDirectory(f, f.project, replacement); moveOwnedDirectory(f, held, f.project);
    const returnedId = await f.guard.rootIdentity(f.project);
    assert.equal(returnedId, originalId);
    reopened = restoreReviewWorkspace(f.project, f.state, taskDirectory, review.id, f.guard, returnedId);
    assert.equal(existsSync(suspensionFile), false);
    assert.deepEqual(await reopened.apply(review.id, ["match.txt"]), [{ relative: "match.txt", status: "applied" }]);
    assert.deepEqual(readFileSync(path.join(f.project, "match.txt")), candidate);
    assert.equal(hashes(f.project)["keep.txt"], before["keep.txt"]);
    assert.deepEqual(hashes(replacement), before, "The identical replacement directory remains untouched");
    reopened.close(); reopened = undefined;
    passed = true;
  } finally {
    for (const active of [reopened, task]) if (active) { try { active.close(); } catch { /* Retain unknown evidence and lock. */ } }
    retainOrClean(f, passed);
  }
});

test("fully legacy suspended evidence remains readable while a half-removed identity binding is rejected", native, async () => {
  const f = fixture();
  let task, reopened, passed = false;
  try {
    task = await prepareReviewWorkspace(f.project, f.state, f.guard);
    writeFileSync(path.join(task.workspace, "match.txt"), candidate);
    const review = await task.seal(), taskDirectory = task.taskDirectory;
    task.suspend(); task = undefined;
    const privateRoot = path.join(taskDirectory, "private"), baselineFile = path.join(privateRoot, "baseline.json"), journalFile = path.join(privateRoot, "apply.jsonl"), suspensionFile = path.join(privateRoot, "suspended.json");
    const baseline = JSON.parse(readFileSync(baselineFile, "utf8")), suspension = JSON.parse(readFileSync(suspensionFile, "utf8"));
    const records = readFileSync(journalFile, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    assert.match(baseline.rootIdentity, /^[a-f0-9]{40}$/);
    assert.equal(records[0].rootIdentity, baseline.rootIdentity);
    // This explicitly generated compatibility fixture models the old on-disk
    // format. It does not rewrite or migrate any retained/user task history.
    delete baseline.version; delete baseline.rootIdentity;
    const legacyBaseline = JSON.stringify(baseline);
    writeFileSync(baselineFile, legacyBaseline); suspension.hashes["baseline.json"] = contentHash(legacyBaseline);
    writeFileSync(suspensionFile, JSON.stringify(suspension));
    const halfBoundHandoff = readFileSync(suspensionFile);
    assert.throws(() => restoreReviewWorkspace(f.project, f.state, taskDirectory, review.id, f.guard), { message: "REVIEW_CONTENT_CHANGED" });
    assert.deepEqual(readFileSync(suspensionFile), halfBoundHandoff);

    delete records[0].rootIdentity;
    const legacyJournal = records.map(record => JSON.stringify(record)).join("\n") + "\n";
    writeFileSync(journalFile, legacyJournal); suspension.hashes["apply.jsonl"] = contentHash(legacyJournal);
    writeFileSync(suspensionFile, JSON.stringify(suspension));
    reopened = restoreReviewWorkspace(f.project, f.state, taskDirectory, review.id, f.guard);
    assert.deepEqual(await reopened.apply(review.id, ["match.txt"]), [{ relative: "match.txt", status: "applied" }]);
    assert.deepEqual(readFileSync(path.join(f.project, "match.txt")), candidate);
    reopened.close(); reopened = undefined;
    assert.deepEqual(readFileSync(baselineFile), Buffer.from(legacyBaseline), "Reading and applying an old review does not migrate its baseline bytes");
    passed = true;
  } finally {
    for (const active of [reopened, task]) if (active) { try { active.close(); } catch { /* Retain unknown evidence and lock. */ } }
    retainOrClean(f, passed);
  }
});
