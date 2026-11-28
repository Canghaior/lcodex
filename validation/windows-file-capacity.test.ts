import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { PROJECT_ENTRY_LIMIT } from "../src/shared/project-limits.js";
import { createRunDirectory } from "./run-directory.js";
import { validationShell } from "./test-runtime.js";
import { contentHash, WindowsFileGuard } from "./windows-file-guard.js";

const options = { skip: process.platform !== "win32" || !existsSync(validationShell), timeout: 180_000 };
const taskId = "12345678-90ab-cdef-1234-567890abcdef";
const rootMarker = `.lcodex-root-${taskId}`;
const markerBytes = Buffer.from(taskId + "\n");
const otherMarker = ".lcodex-root-12345678-90ab-cdef-1234-567890abcdee";
const entryName = (index: number) => `entry-${String(index).padStart(4, "0")}.txt`;
const entryBytes = (index: number) => Buffer.from(`synthetic entry ${index}\n`);

function fixture() {
  const run = createRunDirectory("native capacity 中文");
  const project = path.join(run.root, "project with space");
  mkdirSync(project);
  return { ...run, project, guard: new WindowsFileGuard(validationShell, run.root) };
}
function fill(directory: string, count: number) {
  for (let index = 0; index < count; index++) writeFileSync(path.join(directory, entryName(index)), entryBytes(index), { flag: "wx" });
}

test("the native project entry limit agrees with the shared supported tier", () => {
  assert.equal(PROJECT_ENTRY_LIMIT, 2048);
  const native = readFileSync(path.resolve("validation/windows-file-guard.cs"), "utf8");
  assert.equal(Number(/const int FileLimit = (\d+),/.exec(native)?.[1]), PROJECT_ENTRY_LIMIT);
});

test("ordinary native capture accepts 2047 and 2048 entries, refuses 2049, and does not lower the dependency tier", options, async () => {
  const f = fixture(); let passed = false;
  try {
    fill(f.project, PROJECT_ENTRY_LIMIT - 1);
    assert.equal((await f.guard.capture(f.project)).files.length, 2047);
    writeFileSync(path.join(f.project, entryName(2047)), entryBytes(2047), { flag: "wx" });
    const full = await f.guard.capture(f.project);
    assert.equal(full.files.length, 2048);
    assert.match(full.rootIdentity ?? "", /^[0-9a-f]{40}$/);
    assert.deepEqual(full.files.map(file => [file.relative, file.sha256]), Array.from({ length: 2048 }, (_, index) => [entryName(index), contentHash(entryBytes(index))]));
    writeFileSync(path.join(f.project, entryName(2048)), entryBytes(2048), { flag: "wx" });
    await assert.rejects(f.guard.capture(f.project), { message: "GUARD_ENTRY_LIMIT" });
    const dependencies = await f.guard.captureDependencies(f.project);
    assert.equal(dependencies.files.length, 2049);
    assert.equal(dependencies.rootIdentity, full.rootIdentity);
    assert.deepEqual(readFileSync(path.join(f.project, entryName(2048))), entryBytes(2048));
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("only a verified owned root marker permits 2048 ordinary workspace entries plus the marker", options, async () => {
  const f = fixture(); let passed = false;
  try {
    fill(f.project, PROJECT_ENTRY_LIMIT);
    const marker = path.join(f.project, rootMarker);
    writeFileSync(marker, markerBytes, { flag: "wx" });
    const captured = await f.guard.captureWorkspace(f.project, taskId);
    assert.equal(captured.files.length, 2049);
    const observedMarker = captured.files.find(file => file.relative === rootMarker);
    assert.deepEqual(observedMarker, { relative: rootMarker, sha256: contentHash(markerBytes), base64: markerBytes.toString("base64"), kind: "text" });
    assert.equal(captured.files.find(file => file.relative === entryName(2047))?.sha256, contentHash(entryBytes(2047)));
    // The very same physical tree receives no marker allowance in source mode.
    await assert.rejects(f.guard.capture(f.project), { message: "GUARD_ENTRY_LIMIT" });
    const extra = path.join(f.project, "one-too-many.txt");
    writeFileSync(extra, "extra\n", { flag: "wx" });
    await assert.rejects(f.guard.captureWorkspace(f.project, taskId), { message: "GUARD_ENTRY_LIMIT" });
    unlinkSync(extra);
    const fake = path.join(f.project, otherMarker);
    writeFileSync(fake, "12345678-90ab-cdef-1234-567890abcdee\n", { flag: "wx" });
    await assert.rejects(f.guard.captureWorkspace(f.project, taskId), { message: "GUARD_ENTRY_LIMIT" });
    unlinkSync(fake);
    unlinkSync(path.join(f.project, entryName(2047)));
    const ordinary = await f.guard.capture(f.project);
    assert.equal(ordinary.files.length, 2048);
    assert.equal(ordinary.files.find(file => file.relative === rootMarker)?.sha256, contentHash(markerBytes));
    assert.deepEqual(readFileSync(marker), markerBytes);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("directories, excluded entries and nested marker-shaped files consume ordinary native slots", options, async () => {
  const f = fixture(); let passed = false;
  try {
    fill(f.project, PROJECT_ENTRY_LIMIT - 2);
    const directory = path.join(f.project, "nested"); mkdirSync(directory);
    writeFileSync(path.join(f.project, ".env"), "SYNTHETIC_NOT_A_REAL_SECRET\n", { flag: "wx" });
    const source = await f.guard.capture(f.project);
    assert.equal(source.files.length, 2046);
    assert.deepEqual(source.excluded, [".env"]);
    writeFileSync(path.join(f.project, rootMarker), markerBytes, { flag: "wx" });
    const captured = await f.guard.captureWorkspace(f.project, taskId);
    assert.equal(captured.files.length, 2047);
    assert.deepEqual(captured.excluded, [".env"]);
    writeFileSync(path.join(directory, rootMarker), markerBytes, { flag: "wx" });
    await assert.rejects(f.guard.captureWorkspace(f.project, taskId), { message: "GUARD_ENTRY_LIMIT" });
    const nestedOnly = path.join(f.root, "nested marker is not an owner"), child = path.join(nestedOnly, "child");
    mkdirSync(child, { recursive: true });
    writeFileSync(path.join(child, rootMarker), markerBytes, { flag: "wx" });
    await assert.rejects(f.guard.captureWorkspace(nestedOnly, taskId), { message: "GUARD_ROOT_MARKER_CHANGED" });
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("workspace identity and exact marker bytes are checked natively without accepting missing, case-changed or linked markers", options, async () => {
  const f = fixture(); let passed = false;
  try {
    const marker = path.join(f.project, rootMarker);
    for (const invalid of ["", taskId.toUpperCase(), taskId + "\n", `../${taskId}`]) {
      await assert.rejects(f.guard.captureWorkspace(f.project, invalid), { message: "GUARD_WORKSPACE_ID_INVALID" });
    }
    // Bypass only the TypeScript argument check to exercise the actual native bridge.
    const native = f.guard as unknown as { invoke(request: object): Promise<unknown> };
    for (const invalid of [taskId.toUpperCase(), taskId + "\n"]) {
      assert.deepEqual(await native.invoke({ mode: "workspace", root: f.project, taskId: invalid }),
        { status: "refused", code: "GUARD_WORKSPACE_ID_INVALID", mayHaveChanged: false });
    }
    await assert.rejects(f.guard.captureWorkspace(f.project, taskId), { message: "GUARD_ROOT_MARKER_CHANGED" });
    for (const bytes of [Buffer.from(taskId + "\r\n"), Buffer.from("\ufeff" + taskId + "\n"), Buffer.from("12345678-90ab-cdef-1234-567890abcdee\n")]) {
      writeFileSync(marker, bytes, { flag: "wx" });
      await assert.rejects(f.guard.captureWorkspace(f.project, taskId), { message: "GUARD_ROOT_MARKER_CHANGED" });
      assert.deepEqual(readFileSync(marker), bytes);
      unlinkSync(marker);
    }
    const changedCase = path.join(f.project, rootMarker.toUpperCase());
    writeFileSync(changedCase, markerBytes, { flag: "wx" });
    await assert.rejects(f.guard.captureWorkspace(f.project, taskId), { message: "GUARD_ROOT_MARKER_CHANGED" });
    unlinkSync(changedCase);
    mkdirSync(marker);
    await assert.rejects(f.guard.captureWorkspace(f.project, taskId), { message: "GUARD_ROOT_MARKER_CHANGED" });
    rmdirSync(marker);
    const outside = path.join(f.root, "owned link target"); mkdirSync(outside);
    const target = path.join(outside, "marker.txt"); writeFileSync(target, markerBytes, { flag: "wx" });
    let hardLinked = false;
    try {
      linkSync(target, marker); hardLinked = true;
      await assert.rejects(f.guard.captureWorkspace(f.project, taskId), { message: "GUARD_TYPE_REFUSED" });
    } finally { if (hardLinked) unlinkSync(marker); }
    let junctionCreated = false;
    try {
      symlinkSync(outside, marker, "junction"); junctionCreated = true;
      await assert.rejects(f.guard.captureWorkspace(f.project, taskId), { message: "GUARD_TYPE_REFUSED" });
    } finally { if (junctionCreated) unlinkSync(marker); }
    assert.deepEqual(readFileSync(target), markerBytes);
    writeFileSync(marker, markerBytes, { flag: "wx" });
    assert.equal((await f.guard.captureWorkspace(f.project, taskId)).files.length, 1);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("the verified workspace marker alone is exempt from the unchanged 16 MiB total and 1 MiB per-file limits", options, async () => {
  const f = fixture(); let passed = false;
  try {
    const oneMiB = Buffer.alloc(1024 * 1024, 65), expected = contentHash(oneMiB);
    for (let index = 0; index < 16; index++) writeFileSync(path.join(f.project, `part-${String(index).padStart(2, "0")}.txt`), oneMiB, { flag: "wx" });
    const source = await f.guard.capture(f.project);
    assert.equal(source.files.length, 16);
    assert.equal(source.files.every(file => file.sha256 === expected), true);
    writeFileSync(path.join(f.project, rootMarker), markerBytes, { flag: "wx" });
    const workspace = await f.guard.captureWorkspace(f.project, taskId);
    assert.equal(workspace.files.length, 17);
    assert.equal(workspace.files.filter(file => file.relative !== rootMarker).every(file => file.sha256 === expected), true);
    await assert.rejects(f.guard.capture(f.project), { message: "GUARD_TOTAL_LIMIT" });
    const extra = path.join(f.project, "one-byte-too-many.txt");
    writeFileSync(extra, Buffer.from([65]), { flag: "wx" });
    await assert.rejects(f.guard.captureWorkspace(f.project, taskId), { message: "GUARD_TOTAL_LIMIT" });
    unlinkSync(extra);
    const oversized = path.join(f.project, "part-00.txt");
    writeFileSync(oversized, Buffer.alloc(oneMiB.length + 1, 65));
    await assert.rejects(f.guard.captureWorkspace(f.project, taskId), { message: "GUARD_TEXT_LIMIT" });
    assert.equal(readFileSync(oversized).length, oneMiB.length + 1);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});
