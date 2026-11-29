import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { WorkspaceChoices, validWorkspaceChoice } from "../dist/src/main/storage/workspace-choices.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { snapshot } from "../dist/validation/fixtures.js";

const reconcile = { message: "WORKSPACE_SELECTION_RECONCILE_REQUIRED" }, changed = { message: "WORKSPACE_SELECTION_CHANGED" };
const choice = () => ({ sourceRevision: "1".repeat(64), rootIdentity: "2".repeat(40), scope: { relative: "packages/api", identity: "3".repeat(40) }, name: "@scope/api" });
function fixture() {
  const run = createRunDirectory("workspace choice storage 中文"), directory = path.join(run.root, "app data"), original = path.join(run.root, "original project");
  mkdirSync(directory); mkdirSync(path.join(directory, "projects")); mkdirSync(original);
  writeFileSync(path.join(original, "untouched.txt"), "synthetic original remains untouched\n", { flag: "wx" });
  const project = { id: randomUUID(), name: "project", path: original, files: ["untouched.txt"], excluded: 0, testCommand: "original command" };
  return { ...run, directory, original, project, file: path.join(directory, "projects", `${project.id}.workspace-choice.json`), store: new WorkspaceChoices(directory) };
}

test("choice validation admits only the exact native-bound package shape", () => {
  const valid = choice(); assert.equal(validWorkspaceChoice(valid), true);
  assert.equal(validWorkspaceChoice({ ...valid, name: "ordinary-name", scope: { ...valid.scope, relative: "单包" } }), true);
  for (const value of [null, [], {}, { ...valid, extra: true }, { ...valid, sourceRevision: "A".repeat(64) }, { ...valid, sourceRevision: valid.sourceRevision + "\n" },
    { ...valid, rootIdentity: "2".repeat(39) }, { ...valid, rootIdentity: valid.rootIdentity + "\n" }, { ...valid, scope: null },
    { ...valid, scope: { relative: "packages/api" } }, { ...valid, scope: { ...valid.scope, extra: true } }, { ...valid, scope: { ...valid.scope, identity: "a".repeat(41) } },
    ...["../outside", ".git", "node_modules", "packages/.env", "packages/user's api", "packages/*", "packages/api/"].map(relative => ({ ...valid, scope: { ...valid.scope, relative } })),
    ...["https://private.invalid/name", "UPPERCASE", "@scope/", "../name", "node_modules", "a".repeat(215), "api\n"].map(name => ({ ...valid, name }))]) {
    assert.equal(validWorkspaceChoice(value), false);
  }
});

test("legacy reads write nothing and an explicit initial empty selection is durably versioned", () => {
  const f = fixture(); let passed = false;
  try {
    const original = structuredClone(f.project), before = snapshot(f.directory), projectBefore = snapshot(f.original), empty = f.store.read(f.project);
    assert.deepEqual(empty.choice, null); assert.match(empty.revision, /^[a-f0-9]{64}$/); assert.equal(existsSync(f.file), false);
    assert.deepEqual(new WorkspaceChoices(f.directory).read(f.project), empty); assert.deepEqual(snapshot(f.directory), before);
    assert.deepEqual(readdirSync(f.directory), ["projects"]); assert.deepEqual(readdirSync(path.join(f.directory, "projects")), []);
    const explicit = f.store.save(f.project, empty.revision, null), bytes = readFileSync(f.file);
    assert.equal(explicit.choice, null); assert.notEqual(explicit.revision, empty.revision);
    assert.equal(JSON.parse(bytes).generation, 1); assert.equal(JSON.parse(bytes).choice, null);
    assert.deepEqual(new WorkspaceChoices(f.directory).read(f.project), explicit);
    assert.throws(() => f.store.save(f.project, empty.revision, choice()), changed); assert.deepEqual(readFileSync(f.file), bytes);
    assert.deepEqual(f.store.save(f.project, explicit.revision, null), explicit); assert.deepEqual(readFileSync(f.file), bytes);
    assert.deepEqual(f.project, original); assert.deepEqual(snapshot(f.original), projectBefore);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("select-clear-select cannot revive an old revision and callers cannot mutate the persisted choice", () => {
  const f = fixture(); let passed = false;
  try {
    const value = choice(), empty = f.store.read(f.project), first = f.store.save(f.project, empty.revision, value), firstBytes = readFileSync(f.file);
    assert.deepEqual(f.store.save(f.project, first.revision, structuredClone(value)), first); assert.deepEqual(readFileSync(f.file), firstBytes);
    assert.deepEqual(f.store.save(f.project, first.revision, { name: value.name, scope: { identity: value.scope.identity, relative: value.scope.relative }, rootIdentity: value.rootIdentity, sourceRevision: value.sourceRevision }), first);
    assert.deepEqual(readFileSync(f.file), firstBytes);
    const cleared = new WorkspaceChoices(f.directory).save(f.project, first.revision, null);
    assert.equal(existsSync(f.file), true); assert.equal(JSON.parse(readFileSync(f.file, "utf8")).generation, 2);
    const selectedAgain = f.store.save(f.project, cleared.revision, value), preserved = structuredClone(selectedAgain), bytes = readFileSync(f.file);
    assert.equal(JSON.parse(bytes).generation, 3);
    assert.equal(new Set([empty.revision, first.revision, cleared.revision, selectedAgain.revision]).size, 4);
    for (const stale of [empty.revision, first.revision, cleared.revision, undefined, null, "not-a-revision"]) {
      assert.throws(() => f.store.save(f.project, stale, null), changed); assert.deepEqual(readFileSync(f.file), bytes);
    }
    value.scope.relative = "packages/changed"; value.name = "mutated-input"; selectedAgain.choice.scope.identity = "4".repeat(40);
    assert.deepEqual(new WorkspaceChoices(f.directory).read(f.project), preserved); assert.deepEqual(readFileSync(f.file), bytes);
    assert.equal(readFileSync(path.join(f.original, "untouched.txt"), "utf8"), "synthetic original remains untouched\n");
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("project id, registered path and app data directory bind the record without inspecting the original project", () => {
  const f = fixture(); let passed = false;
  try {
    const selected = f.store.save(f.project, f.store.read(f.project).revision, choice()), bytes = readFileSync(f.file);
    const other = { ...f.project, id: randomUUID() }, otherEmpty = f.store.read(other);
    assert.notEqual(otherEmpty.revision, selected.revision); assert.equal(otherEmpty.choice, null);
    const otherFile = path.join(f.directory, "projects", `${other.id}.workspace-choice.json`); writeFileSync(otherFile, bytes, { flag: "wx" });
    assert.throws(() => f.store.read(other), reconcile); assert.throws(() => f.store.save(other, otherEmpty.revision, null), reconcile); assert.deepEqual(readFileSync(otherFile), bytes);
    const anotherPath = { ...f.project, path: path.join(f.root, "a path that does not exist") };
    assert.throws(() => f.store.read(anotherPath), reconcile); assert.equal(existsSync(anotherPath.path), false); assert.deepEqual(readFileSync(f.file), bytes);
    const secondData = path.join(f.root, "second app data"); mkdirSync(secondData); mkdirSync(path.join(secondData, "projects"));
    const secondFile = path.join(secondData, "projects", path.basename(f.file)); writeFileSync(secondFile, bytes, { flag: "wx" });
    assert.throws(() => new WorkspaceChoices(secondData).read(f.project), reconcile); assert.deepEqual(readFileSync(secondFile), bytes);
    if (process.platform === "win32") assert.deepEqual(f.store.read({ ...f.project, path: f.project.path.toUpperCase() }), selected);
    assert.throws(() => f.store.read({ ...f.project, id: "../outside" }), reconcile);
    assert.throws(() => new WorkspaceChoices(f.original).read(f.project), reconcile);
    assert.deepEqual(readdirSync(f.original), ["untouched.txt"]);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("damaged, partial, oversized or exhausted records are preserved and never reset to an empty selection", () => {
  const f = fixture(); let passed = false;
  try {
    const selected = f.store.save(f.project, f.store.read(f.project).revision, choice()), healthy = readFileSync(f.file), record = JSON.parse(healthy);
    const partial = { ...record }; delete partial.choice;
    const damaged = [Buffer.from('{"version":1'), Buffer.from(" ".repeat(16 * 1024 + 1)), Buffer.from("null"),
      ...[partial, { ...record, extra: true }, { ...record, version: 2 }, { ...record, choiceId: "not-a-uuid" },
        { ...record, projectBinding: "0".repeat(64) }, ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(generation => ({ ...record, generation })),
        { ...record, choice: { ...record.choice, scope: { relative: "packages/api" } } }].map(value => Buffer.from(JSON.stringify(value)))];
    for (const bytes of damaged) {
      writeFileSync(f.file, bytes);
      assert.throws(() => f.store.read(f.project), reconcile); assert.throws(() => f.store.save(f.project, selected.revision, null), reconcile);
      assert.deepEqual(readFileSync(f.file), bytes);
    }
    writeFileSync(f.file, JSON.stringify({ ...record, generation: Number.MAX_SAFE_INTEGER }));
    const exhausted = f.store.read(f.project), exhaustedBytes = readFileSync(f.file);
    assert.throws(() => f.store.save(f.project, exhausted.revision, null), reconcile); assert.deepEqual(readFileSync(f.file), exhaustedBytes);
    writeFileSync(f.file, healthy);
    assert.throws(() => f.store.save(f.project, selected.revision, { ...choice(), scope: null }), reconcile); assert.deepEqual(readFileSync(f.file), healthy);
    assert.equal(readdirSync(path.join(f.directory, "projects")).some(name => name.endsWith(".tmp")), false);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("hard-linked records and a redirected sidecar directory cannot be read as authority or overwritten", { skip: process.platform !== "win32" }, () => {
  const f = fixture(); let passed = false;
  try {
    const selected = f.store.save(f.project, f.store.read(f.project).revision, choice()), bytes = readFileSync(f.file);
    const target = path.join(f.root, "owned link target.json"); writeFileSync(target, bytes, { flag: "wx" });
    assert.equal(path.dirname(f.file), path.join(f.directory, "projects")); assert.equal(lstatSync(f.file).isSymbolicLink(), false);
    unlinkSync(f.file); let linked = false;
    try {
      linkSync(target, f.file); linked = true;
      assert.throws(() => f.store.read(f.project), reconcile); assert.throws(() => f.store.save(f.project, selected.revision, null), reconcile);
      assert.deepEqual(readFileSync(target), bytes);
    } finally { if (linked) unlinkSync(f.file); }
    writeFileSync(f.file, bytes, { flag: "wx" });
    const projects = path.join(f.directory, "projects"), held = path.join(f.directory, "held projects"), redirected = path.join(f.root, "redirected project sidecars");
    mkdirSync(redirected); writeFileSync(path.join(redirected, path.basename(f.file)), bytes, { flag: "wx" });
    const canonical = value => realpathSync.native(value).replace(/^\\\\\?\\/, "");
    assert.equal(canonical(projects).toLowerCase(), projects.toLowerCase()); assert.equal(canonical(f.directory).toLowerCase(), f.directory.toLowerCase());
    assert.equal(path.dirname(projects), f.directory); assert.equal(path.dirname(held), f.directory); assert.equal(existsSync(held), false);
    renameSync(projects, held); let junction = false;
    try {
      symlinkSync(redirected, projects, "junction"); junction = true;
      assert.throws(() => f.store.read(f.project), reconcile); assert.throws(() => f.store.save(f.project, selected.revision, null), reconcile);
      assert.deepEqual(readFileSync(path.join(redirected, path.basename(f.file))), bytes);
    } finally {
      if (junction) unlinkSync(projects);
      assert.equal(canonical(held).toLowerCase(), held.toLowerCase()); assert.equal(existsSync(projects), false);
      renameSync(held, projects);
    }
    assert.deepEqual(f.store.read(f.project), selected); assert.deepEqual(readFileSync(f.file), bytes);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});
