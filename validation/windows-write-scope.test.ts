import assert from "node:assert/strict";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRunDirectory } from "./run-directory.js";
import { snapshot } from "./fixtures.js";
import { validationShell } from "./test-runtime.js";
import { contentHash, WindowsFileGuard, type ApplyResult, type CapturedWriteScope } from "./windows-file-guard.js";

const options = { skip: process.platform !== "win32" || !existsSync(validationShell), timeout: 150_000 };
const relative = "packages/api", initial = Buffer.from("synthetic original\r\n"), changed = Buffer.from("approved synthetic change\n");
const manifestBytes = Buffer.from('{"name":"synthetic-api"}\n');
const canonical = (value: string) => realpathSync.native(value).replace(/^\\\\\?\\/, "");
function fixture() {
  const run = createRunDirectory("native write scope 中文"), project = path.join(run.root, "original project");
  const selected = path.join(project, "packages", "api");
  function seedPackage() {
    mkdirSync(selected, { recursive: true });
    writeFileSync(path.join(selected, "change.txt"), initial, { flag: "wx" });
    writeFileSync(path.join(selected, "delete.txt"), initial, { flag: "wx" });
    writeFileSync(path.join(selected, "package.json"), manifestBytes, { flag: "wx" });
  }
  function seed() {
    mkdirSync(project); seedPackage();
    for (const sibling of ["site", "api-other"]) {
      const directory = path.join(project, "packages", sibling); mkdirSync(directory);
      writeFileSync(path.join(directory, "keep.txt"), initial, { flag: "wx" });
    }
    writeFileSync(path.join(project, "root.txt"), initial, { flag: "wx" });
  }
  seed();
  return { ...run, project, selected, seed, seedPackage, guard: new WindowsFileGuard(validationShell, run.root) };
}
type Fixture = ReturnType<typeof fixture>;
function ownedRename(f: Fixture, source: string, destination: string): () => void {
  const root = path.resolve(f.root), from = path.resolve(source), to = path.resolve(destination);
  assert.equal(canonical(root).toLowerCase(), root.toLowerCase());
  for (const target of [from, to]) {
    const within = path.relative(root, target);
    assert.equal(!!within && within !== ".." && !within.startsWith(".." + path.sep) && !path.isAbsolute(within), true);
  }
  assert.equal(canonical(from).toLowerCase(), from.toLowerCase());
  assert.equal(canonical(path.dirname(to)).toLowerCase(), path.dirname(to).toLowerCase());
  assert.equal(lstatSync(from).isDirectory(), true); assert.equal(lstatSync(from).isSymbolicLink(), false);
  assert.equal(existsSync(to), false);
  return () => renameSync(from, to);
}
function noWrite(result: ApplyResult, code: string) {
  assert.deepEqual(result, { status: "refused", code, mayHaveChanged: false });
}
function raw(guard: WindowsFileGuard) {
  return (guard as unknown as { invoke(request: object): Promise<Record<string, unknown>> }).invoke.bind(guard);
}

test("scoped capture binds the whole source and one existing package, while scoped edits and legacy results keep their contracts", options, async () => {
  const f = fixture(); let passed = false;
  try {
    const captured = await f.guard.captureScoped(f.project, relative), ordinary = await f.guard.capture(f.project);
    const { scope, ...tree } = captured;
    assert.deepEqual(tree, ordinary); assert.equal(scope.relative, relative);
    assert.equal(scope.identity, await f.guard.rootIdentity(f.selected));
    assert.notEqual(scope.identity, captured.rootIdentity);
    assert.equal(captured.files.some(file => file.relative === "packages/site/keep.txt"), true);
    assert.equal(Object.hasOwn(await raw(f.guard)({ mode: "capture", root: f.project }), "scope"), false);
    assert.deepEqual(await f.guard.apply(f.project, `${relative}/change.txt`, "0".repeat(64), changed, undefined, captured.rootIdentity, scope), { status: "conflict" });
    assert.deepEqual(readFileSync(path.join(f.selected, "change.txt")), initial);
    assert.deepEqual(await f.guard.apply(f.project, `${relative}/change.txt`, contentHash(initial), changed, undefined, captured.rootIdentity, scope), { status: "applied" });
    assert.deepEqual(await f.guard.apply(f.project, `${relative}/new/deeper/new.txt`, null, changed, undefined, captured.rootIdentity, scope), { status: "applied" });
    assert.deepEqual(await f.guard.apply(f.project, `${relative}/delete.txt`, contentHash(initial), null, undefined, captured.rootIdentity, scope), { status: "applied" });
    assert.deepEqual(readFileSync(path.join(f.selected, "new/deeper/new.txt")), changed);
    assert.equal(existsSync(path.join(f.selected, "delete.txt")), false);
    assert.deepEqual(readFileSync(path.join(f.project, "packages/site/keep.txt")), initial);
    assert.deepEqual(await f.guard.apply(f.project, "root.txt", contentHash(initial), changed, undefined, captured.rootIdentity), { status: "applied" });
    assert.deepEqual(await f.guard.apply(f.project, "legacy.txt", null, initial), { status: "applied" });
    assert.deepEqual(await f.guard.apply(f.project, "package.json", null, manifestBytes), { status: "applied" });
    assert.equal((await f.guard.captureScoped(f.project, "PACKAGES/API")).scope.identity, scope.identity);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("replacing only the original package with identical bytes cannot receive edits or new parents; moving the actual package back restores eligibility", options, async () => {
  const f = fixture(); let passed = false;
  try {
    const captured = await f.guard.captureScoped(f.project, relative), before = snapshot(f.project), heldA = path.join(f.root, "held actual package A");
    ownedRename(f, f.selected, heldA)(); f.seedPackage();
    const replacement = await f.guard.captureScoped(f.project, relative);
    assert.equal(replacement.rootIdentity, captured.rootIdentity); assert.notEqual(replacement.scope.identity, captured.scope.identity);
    assert.deepEqual(snapshot(f.project), before); let locked = 0;
    noWrite(await f.guard.apply(f.project, `${relative}/change.txt`, contentHash(initial), changed, () => { locked++; }, captured.rootIdentity, captured.scope), "GUARD_SCOPE_CHANGED");
    noWrite(await f.guard.apply(f.project, `${relative}/new/deeper.txt`, null, changed, () => { locked++; }, captured.rootIdentity, captured.scope), "GUARD_SCOPE_CHANGED");
    assert.equal(locked, 0); assert.equal(existsSync(path.join(f.selected, "new")), false);
    assert.deepEqual(snapshot(f.project), before); assert.deepEqual(readFileSync(path.join(heldA, "change.txt")), initial);
    const heldB = path.join(f.root, "held replacement B"); ownedRename(f, f.selected, heldB)(); ownedRename(f, heldA, f.selected)();
    assert.deepEqual(await f.guard.apply(f.project, `${relative}/change.txt`, contentHash(initial), changed, undefined, captured.rootIdentity, captured.scope), { status: "applied" });
    assert.deepEqual(readFileSync(path.join(heldB, "change.txt")), initial); assert.deepEqual(readFileSync(path.join(f.selected, "change.txt")), changed);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("a missing selected package or its ancestor is never recreated and roots or sibling prefixes cannot borrow its scope", options, async () => {
  const f = fixture(); let passed = false;
  try {
    const captured = await f.guard.captureScoped(f.project, relative), before = snapshot(f.project);
    for (const target of ["root.txt", relative, "packages/site/new/deeper.txt", "packages/api-other/new/deeper.txt"]) {
      noWrite(await f.guard.apply(f.project, target, null, changed, undefined, captured.rootIdentity, captured.scope), "GUARD_SCOPE_REFUSED");
    }
    for (const filename of ["package.json", "PACKAGE-LOCK.JSON", "npm-shrinkwrap.json"]) {
      noWrite(await f.guard.apply(f.project, `${relative}/${filename}`, filename === "package.json" ? contentHash(manifestBytes) : null, changed,
        undefined, captured.rootIdentity, captured.scope), "GUARD_SCOPE_REFUSED");
    }
    noWrite(await f.guard.apply(f.project, `${relative}/PACKAGE.JSON`, contentHash(manifestBytes), null,
      undefined, captured.rootIdentity, captured.scope), "GUARD_SCOPE_REFUSED");
    noWrite(await f.guard.apply(f.project, `${relative}/.env`, null, changed, undefined, captured.rootIdentity, captured.scope), "GUARD_EXCLUDED");
    assert.deepEqual(snapshot(f.project), before);
    const held = path.join(f.root, "held missing package"); ownedRename(f, f.selected, held)();
    await assert.rejects(f.guard.captureScoped(f.project, relative), { message: "GUARD_SCOPE_MISSING" });
    noWrite(await f.guard.apply(f.project, `${relative}/new/deeper.txt`, null, changed, undefined, captured.rootIdentity, captured.scope), "GUARD_SCOPE_MISSING");
    assert.equal(existsSync(f.selected), false);
    noWrite(await f.guard.apply(f.project, "absent/api/new.txt", null, changed, undefined, captured.rootIdentity, { relative: "absent/api", identity: captured.scope.identity }), "GUARD_SCOPE_MISSING");
    assert.equal(existsSync(path.join(f.project, "absent")), false);
    assert.deepEqual(readFileSync(path.join(held, "change.txt")), initial);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("replacing the complete root is rejected before selected-package checks or creation", options, async () => {
  const f = fixture(); let passed = false;
  try {
    const captured = await f.guard.captureScoped(f.project, relative), before = snapshot(f.project), held = path.join(f.root, "held complete original");
    ownedRename(f, f.project, held)(); f.seed();
    const current = await f.guard.captureScoped(f.project, relative);
    assert.notEqual(current.rootIdentity, captured.rootIdentity); assert.deepEqual(snapshot(f.project), before);
    noWrite(await f.guard.apply(f.project, `${relative}/new/deep.txt`, null, changed, undefined, captured.rootIdentity, captured.scope), "GUARD_ROOT_CHANGED");
    assert.equal(existsSync(path.join(f.selected, "new")), false); assert.deepEqual(snapshot(f.project), before); assert.deepEqual(snapshot(held), before);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("malformed scope fields and explicit null never fall back to unrestricted apply, including direct bridge requests", options, async () => {
  const f = fixture(); let passed = false;
  try {
    const captured = await f.guard.captureScoped(f.project, relative), before = snapshot(f.project);
    const malformed: unknown[] = [null, {}, { relative }, { identity: captured.scope.identity }, { ...captured.scope, extra: true },
      { relative: "../api", identity: captured.scope.identity }, { ...captured.scope, identity: "A".repeat(40) }, { ...captured.scope, identity: captured.scope.identity + "\n" }];
    for (const value of malformed) {
      await assert.rejects(f.guard.apply(f.project, `${relative}/never/new.txt`, null, changed, undefined, captured.rootIdentity, value as CapturedWriteScope), { message: "GUARD_APPLY_INVALID" });
    }
    await assert.rejects(f.guard.apply(f.project, `${relative}/never/new.txt`, null, changed, undefined, undefined, captured.scope), { message: "GUARD_APPLY_INVALID" });
    await assert.rejects(f.guard.apply(f.project, `${relative}/never/new.txt`, null, changed, undefined, captured.rootIdentity + "\n", captured.scope), { message: "GUARD_APPLY_INVALID" });
    const request = { mode: "apply", root: f.project, relative: `${relative}/never/new.txt`, expected: null, base64: changed.toString("base64"), expectedRootIdentity: captured.rootIdentity };
    for (const value of malformed) {
      assert.deepEqual(await raw(f.guard)({ ...request, expectedScope: value }), { status: "refused", code: "GUARD_SCOPE_INVALID", mayHaveChanged: false });
    }
    const { expectedRootIdentity: _identity, ...withoutIdentity } = request;
    for (const base of [withoutIdentity, { ...request, expectedRootIdentity: null }]) {
      assert.deepEqual(await raw(f.guard)({ ...base, expectedScope: captured.scope }), { status: "refused", code: "GUARD_SCOPE_INVALID", mayHaveChanged: false });
    }
    assert.deepEqual(await raw(f.guard)({ ...request, relative: "root.txt", expected: "0".repeat(64), expectedRootIdentity: null }), { status: "conflict" });
    for (const value of ["node_modules", "packages/.env", "packages/user's api", "packages\\api", "packages/api/", "packages/api."]) {
      await assert.rejects(f.guard.captureScoped(f.project, value), { message: "GUARD_SCOPE_INVALID" });
      assert.deepEqual(await raw(f.guard)({ mode: "scoped", root: f.project, writableSubdirectory: value }), { status: "refused", code: "GUARD_SCOPE_INVALID", mayHaveChanged: false });
    }
    await assert.rejects(f.guard.captureScoped(f.project, "root.txt"), { message: "GUARD_SCOPE_TYPE_REFUSED" });
    assert.equal(existsSync(path.join(f.selected, "never")), false); assert.deepEqual(snapshot(f.project), before);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("the root and package handles remain held through onLocked, and junctions or hard-linked targets never redirect a scoped write", options, async () => {
  const f = fixture(); let passed = false;
  try {
    const captured = await f.guard.captureScoped(f.project, relative);
    const attempts = [ownedRename(f, f.project, path.join(f.root, "moved root")),
      ownedRename(f, path.join(f.project, "packages"), path.join(f.root, "moved packages")),
      ownedRename(f, f.selected, path.join(f.root, "moved selected"))];
    const errors: (string | null)[] = []; let locks = 0;
    const result = await f.guard.apply(f.project, `${relative}/change.txt`, contentHash(initial), changed, () => {
      locks++;
      for (const attempt of attempts) {
        try { attempt(); errors.push(null); } catch (error) { errors.push((error as NodeJS.ErrnoException).code ?? "UNKNOWN"); }
      }
    }, captured.rootIdentity, captured.scope);
    assert.deepEqual(result, { status: "applied" }); assert.equal(locks, 1);
    assert.equal(errors.length, 3); assert.equal(errors.every(code => code === "EPERM" || code === "EBUSY" || code === "EACCES"), true);
    assert.deepEqual(readFileSync(path.join(f.selected, "change.txt")), changed);
    const held = path.join(f.root, "held link target"); ownedRename(f, f.selected, held)(); let junction = false;
    try {
      symlinkSync(held, f.selected, "junction"); junction = true;
      await assert.rejects(f.guard.captureScoped(f.project, relative), { message: "GUARD_TYPE_REFUSED" });
      noWrite(await f.guard.apply(f.project, `${relative}/change.txt`, contentHash(changed), initial, undefined, captured.rootIdentity, captured.scope), "GUARD_TYPE_REFUSED");
    } finally { if (junction) unlinkSync(f.selected); }
    ownedRename(f, held, f.selected)();
    const external = path.join(f.root, "owned hardlink target.txt"), linked = path.join(f.selected, "hard.txt");
    writeFileSync(external, initial, { flag: "wx" }); let hard = false;
    try {
      linkSync(external, linked); hard = true;
      noWrite(await f.guard.apply(f.project, `${relative}/hard.txt`, contentHash(initial), changed, undefined, captured.rootIdentity, captured.scope), "GUARD_TYPE_REFUSED");
      assert.deepEqual(readFileSync(external), initial);
    } finally { if (hard) unlinkSync(linked); }
    assert.deepEqual(readFileSync(path.join(f.project, "packages/site/keep.txt")), initial);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});
