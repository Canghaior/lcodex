import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inspectDirectDependencies, parseDirectDependencies } from "../dist/src/main/projects/dependencies.js";
import { contentHash, WindowsFileGuard } from "../dist/validation/windows-file-guard.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { validationShell } from "../dist/validation/test-runtime.js";

const rootIdentity = "1".repeat(40), dependencyIdentity = "2".repeat(40);
const project = () => ({ id: randomUUID(), name: "synthetic dependencies", path: "D:\\synthetic project", files: [], excluded: 0 });
function capture(entries, identity = rootIdentity, excluded = []) {
  return { rootIdentity: identity, excluded, files: Object.entries(entries).map(([relative, value]) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
    return { relative, sha256: contentHash(bytes), base64: bytes.toString("base64"), kind: bytes.includes(0) ? "binary" : "text" };
  }) };
}
function sample(extra = {}, installed = true, lockVersion = 3) {
  const manifest = { name: "fixture", packageManager: "npm@11.6.0", dependencies: { alpha: "^1.0.0", "@scope/beta": ">=2 <3" },
    devDependencies: { compiler: "~3.1.0" }, optionalDependencies: { optional: "1.0.0" }, peerDependencies: { peer: "*" }, ...extra };
  const root = {};
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) if (manifest[field] !== undefined) root[field] = manifest[field];
  const lock = { lockfileVersion: lockVersion, packages: { "": root, "node_modules/alpha": { version: "1.2.0" },
    "node_modules/@scope/beta": { version: "2.5.0" }, "node_modules/compiler": { version: "3.1.7" }, "node_modules/optional": { version: "1.0.0" } } };
  const source = capture({ "package.json": manifest, "package-lock.json": lock }, rootIdentity, installed ? ["node_modules"] : []);
  const dependencies = installed ? capture({ "alpha/package.json": { name: "alpha", version: "1.2.0" },
    "@scope/beta/package.json": { name: "@scope/beta", version: "2.4.0" }, "compiler/package.json": { name: "compiler", version: "3.1.7" } }, dependencyIdentity) : undefined;
  return { manifest, lock, source, dependencies };
}

test("ordinary npm direct metadata is classified separately from peer and optional absence", () => {
  for (const version of [2, 3]) {
    const f = sample({}, true, version), result = parseDirectDependencies(f.source, f.dependencies);
    assert.equal(result.status, "checked"); assert.match(result.sourceRevision, /^[a-f0-9]{64}$/);
    assert.deepEqual(result.entries.map(entry => [entry.name, entry.kind, entry.state]), [["@scope/beta", "runtime", "version-mismatch"],
      ["alpha", "runtime", "matches-lock"], ["compiler", "development", "matches-lock"], ["optional", "optional", "not-installed-optional"], ["peer", "peer", "unverified"]]);
    assert.deepEqual(result.entries.find(entry => entry.name === "@scope/beta"), { name: "@scope/beta", kind: "runtime", state: "version-mismatch", expectedVersion: "2.5.0", installedVersion: "2.4.0" });
  }
  const absent = sample({}, false), report = parseDirectDependencies(absent.source);
  assert.equal(report.entries.find(entry => entry.name === "alpha").state, "missing");
  assert.equal(report.entries.find(entry => entry.name === "optional").state, "not-installed-optional");
});

test("the inspector captures exactly node_modules and binds both sampled directory identities and source evidence", async () => {
  const f = sample(), selected = project(), calls = [], original = structuredClone(selected);
  const guard = { async capture(root) { calls.push(["capture", root]); return f.source; },
    async captureDependencies(root) { calls.push(["dependencies", root]); return f.dependencies; },
    async rootIdentity(root) { calls.push(["identity", root]); return root === selected.path ? rootIdentity : dependencyIdentity; } };
  const result = await inspectDirectDependencies(selected, guard);
  assert.equal(result.status, "checked"); assert.deepEqual(selected, original);
  assert.deepEqual(calls.filter(call => call[0] === "dependencies"), [["dependencies", path.join(selected.path, "node_modules")]]);
  assert.deepEqual(calls.filter(call => call[0] === "capture"), [["capture", selected.path], ["capture", selected.path]]);
  assert.equal(calls.filter(call => call[0] === "identity" && call[1] === selected.path).length, 2);
  assert.equal(calls.filter(call => call[0] === "identity" && call[1] !== selected.path).length, 2);
});

test("root, dependency directory or source drift never yields checked rows from a mixed sample", async () => {
  for (const drift of ["project-before", "project-after", "dependency-before", "dependency-after", "source", "root-final"]) {
    const f = sample(), selected = project(); let sourceCalls = 0, rootCalls = 0, dependencyCalls = 0;
    const result = await inspectDirectDependencies(selected, {
      async capture() {
        if (++sourceCalls === 2 && drift === "source") return capture({ "package.json": f.manifest, "package-lock.json": f.lock, "changed.txt": "concurrent edit" }, rootIdentity, ["node_modules"]);
        return sourceCalls === 2 && drift === "root-final" ? { ...f.source, rootIdentity: "3".repeat(40) } : f.source;
      },
      async captureDependencies() { return f.dependencies; },
      async rootIdentity(root) {
        if (root === selected.path) return (++rootCalls === (drift === "project-before" ? 1 : 2) && drift.startsWith("project-")) ? "3".repeat(40) : rootIdentity;
        return (++dependencyCalls === (drift === "dependency-before" ? 1 : 2) && drift.startsWith("dependency-")) ? "3".repeat(40) : dependencyIdentity;
      },
    });
    assert.equal(result.status, "unverified", drift); assert.deepEqual(result.entries, [], drift); assert.equal(result.sourceRevision, undefined, drift);
  }
});

test("unsupported sources, script bodies, credential URLs and malformed version strings never escape in a report", () => {
  const marker = "SYNTHETIC_PRIVATE_DEPENDENCY_TOKEN", f = sample({ dependencies: { alpha: `https://user:${marker}@example.invalid/a.tgz`, alias: "npm:alpha@1.2.0", local: "file:../outside", linked: "workspace:*" },
    scripts: { preinstall: `node write-marker.cjs ${marker}` } });
  f.lock.packages["node_modules/alpha"].resolved = `https://user:${marker}@example.invalid/a.tgz`;
  const source = capture({ "package.json": f.manifest, "package-lock.json": f.lock }, rootIdentity, ["node_modules"]);
  const result = parseDirectDependencies(source, f.dependencies);
  assert.equal(result.status, "checked");
  for (const name of ["alpha", "alias", "local", "linked"]) assert.deepEqual(result.entries.find(entry => entry.name === name), { name, kind: "runtime", state: "unsupported" });
  assert.equal(JSON.stringify(result).includes(marker), false); assert.equal(JSON.stringify(result).includes("file:"), false);
  const valid = sample(); valid.dependencies = capture({ "alpha/package.json": { name: "alpha", version: `https://${marker}` } }, dependencyIdentity);
  const invalid = parseDirectDependencies(valid.source, valid.dependencies);
  assert.equal(invalid.entries.find(entry => entry.name === "alpha").state, "metadata-invalid"); assert.equal(JSON.stringify(invalid).includes(marker), false);
});

test("a normal requested range cannot hide a non-registry, credentialed or malformed lock resolution", () => {
  const marker = "SYNTHETIC_PRIVATE_RESOLUTION";
  for (const resolved of ["file:../outside", "git+https://example.invalid/repo.git", "git://example.invalid/repo", "http://example.invalid/a.tgz",
    `https://user:${marker}@example.invalid/a.tgz`, `https://${marker}@example.invalid/a.tgz`, `https://example.invalid/a.tgz?token=${marker}`, "https://example.invalid/a.tgz#fragment",
    "https://example.invalid/a.tgz?", "https://example.invalid/a.tgz#", "https://@example.invalid/a.tgz", "https:///example.invalid/a.tgz",
    "https://example.invalid/a/../a.tgz", "https://example.invalid/a/%2e%2E/a.tgz", "https://example.invalid\\@another.invalid/a.tgz",
    "https://example.invalid/a\ntarball", null, 42, {}]) {
    const f = sample(); f.lock.packages["node_modules/alpha"].resolved = resolved;
    const result = parseDirectDependencies(capture({ "package.json": f.manifest, "package-lock.json": f.lock }, rootIdentity, ["node_modules"]), f.dependencies);
    assert.deepEqual(result.entries.find(entry => entry.name === "alpha"), { name: "alpha", kind: "runtime", state: "unsupported" }, JSON.stringify(resolved));
    assert.equal(JSON.stringify(result).includes(marker), false);
  }
  const f = sample(); f.lock.packages["node_modules/alpha"].resolved = "https://registry.npmjs.org/alpha/-/alpha-1.2.0.tgz";
  const result = parseDirectDependencies(capture({ "package.json": f.manifest, "package-lock.json": f.lock }, rootIdentity, ["node_modules"]), f.dependencies);
  assert.equal(result.entries.find(entry => entry.name === "alpha").state, "matches-lock");
  assert.equal(JSON.stringify(result).includes("https://"), false);
});

test("missing or ambiguous metadata, unsupported layouts and the 128-entry cap fail explicitly", () => {
  assert.equal(parseDirectDependencies(capture({ "package.json": {} })).status, "not-declared");
  assert.equal(parseDirectDependencies(capture({})).code, "DEPENDENCY_MANIFEST_MISSING");
  assert.equal(parseDirectDependencies(capture({ "package.json": "{bad" })).code, "DEPENDENCY_MANIFEST_INVALID");
  for (const extra of [{ workspaces: [] }, { packageManager: "pnpm@10.0.0" }]) assert.equal(parseDirectDependencies(sample(extra).source).status, "unsupported");
  const f = sample();
  assert.equal(parseDirectDependencies(capture({ "package.json": f.manifest })).code, "DEPENDENCY_LOCK_MISSING");
  assert.equal(parseDirectDependencies(capture({ "package.json": f.manifest, "package-lock.json": f.lock, "npm-shrinkwrap.json": f.lock })).code, "DEPENDENCY_LOCK_AMBIGUOUS");
  assert.equal(parseDirectDependencies(sample({}, true, 1).source).code, "DEPENDENCY_LOCK_VERSION_UNSUPPORTED");
  const altered = structuredClone(f.lock); altered.packages[""].dependencies.alpha = "2.0.0";
  assert.equal(parseDirectDependencies(capture({ "package.json": f.manifest, "package-lock.json": altered })).code, "DEPENDENCY_LOCK_DECLARATIONS_CHANGED");
  const many = Object.fromEntries(Array.from({ length: 129 }, (_, index) => [`p${index}`, "1.0.0"]));
  assert.equal(parseDirectDependencies(sample({ dependencies: many }).source).code, "DEPENDENCY_LIMIT");
  const bounded = { ...many }; delete bounded.p128;
  const exactly128 = sample({ dependencies: bounded, devDependencies: {}, optionalDependencies: {}, peerDependencies: {} }, false);
  assert.equal(parseDirectDependencies(exactly128.source).entries.length, 128);
  assert.equal(parseDirectDependencies(sample({ dependencies: { "../outside": "1.0.0" } }).source).code, "DEPENDENCY_DECLARATION_UNSUPPORTED");
  const duplicate = { ...f.source, files: [...f.source.files, { ...f.source.files[0], relative: "PACKAGE.JSON" }] };
  assert.equal(parseDirectDependencies(duplicate).code, "DEPENDENCY_CAPTURE_INVALID");
  assert.equal(parseDirectDependencies(f.source, { ...f.dependencies, excluded: ["alpha/.env"] }).code, "DEPENDENCY_CAPTURE_REFUSED");
});

test("a missing dependency root is not silently substituted after native capture refusal", async () => {
  const f = sample(), selected = project(); let captures = 0;
  const result = await inspectDirectDependencies(selected, { async capture() { return f.source; },
    async rootIdentity(root) { return root === selected.path ? rootIdentity : dependencyIdentity; },
    async captureDependencies() { captures++; throw new Error("GUARD_TYPE_REFUSED SYNTHETIC_PRIVATE_PATH"); } });
  assert.equal(captures, 1); assert.deepEqual(result, { status: "unverified", entries: [], code: "DEPENDENCY_CAPTURE_REFUSED" });
});

const native = { skip: process.platform !== "win32" || !existsSync(validationShell), timeout: 180_000 };
test("native dependency inspection is read-only and rejects linked, hard-linked and sensitive dependency trees", native, async () => {
  const run = createRunDirectory("project dependencies 中文"), root = path.join(run.root, "small npm project"), outside = path.join(run.root, "outside package");
  const modules = path.join(root, "node_modules"), packageRoot = path.join(modules, "alpha"), selected = { ...project(), path: root };
  let passed = false, junction;
  try {
    mkdirSync(packageRoot, { recursive: true }); mkdirSync(outside);
    const manifest = { name: "synthetic", dependencies: { alpha: "^1.0.0" }, scripts: { pretest: "node marker.cjs", test: "node marker.cjs" } };
    const lock = { lockfileVersion: 3, packages: { "": { dependencies: manifest.dependencies }, "node_modules/alpha": { version: "1.1.0" } } };
    writeFileSync(path.join(root, "package.json"), JSON.stringify(manifest)); writeFileSync(path.join(root, "package-lock.json"), JSON.stringify(lock));
    const markerSource = "require('node:fs').writeFileSync('UNEXPECTED_EXECUTION.txt','must not execute');\n";
    writeFileSync(path.join(root, "marker.cjs"), markerSource); writeFileSync(path.join(packageRoot, "index.js"), markerSource);
    writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: "alpha", version: "1.1.0", main: "index.js", scripts: { postinstall: "node index.js" } }));
    const guard = new WindowsFileGuard(validationShell, run.root), initial = await guard.capture(root), dependencyInitial = await guard.captureDependencies(modules);
    const report = await inspectDirectDependencies(selected, guard);
    assert.equal(report.status, "checked"); assert.deepEqual(report.entries, [{ name: "alpha", kind: "runtime", state: "matches-lock", expectedVersion: "1.1.0", installedVersion: "1.1.0" }]);
    assert.deepEqual(await guard.capture(root), initial); assert.deepEqual(await guard.captureDependencies(modules), dependencyInitial);
    assert.equal(existsSync(path.join(root, "UNEXPECTED_EXECUTION.txt")), false); assert.equal(existsSync(path.join(packageRoot, "UNEXPECTED_EXECUTION.txt")), false);

    const secret = path.join(packageRoot, ".env"); writeFileSync(secret, "SYNTHETIC_DEPENDENCY_SECRET");
    assert.deepEqual(await inspectDirectDependencies(selected, guard), { status: "unverified", entries: [], code: "DEPENDENCY_CAPTURE_REFUSED" });
    unlinkSync(secret);
    const outsideFile = path.join(outside, "private.txt"), hard = path.join(packageRoot, "linked.txt"); writeFileSync(outsideFile, "outside remains unchanged");
    linkSync(outsideFile, hard);
    assert.equal((await inspectDirectDependencies(selected, guard)).code, "DEPENDENCY_CAPTURE_REFUSED"); unlinkSync(hard);
    junction = path.join(modules, "linked-package"); symlinkSync(outside, junction, "junction");
    assert.equal((await inspectDirectDependencies(selected, guard)).code, "DEPENDENCY_CAPTURE_REFUSED"); unlinkSync(junction); junction = undefined;
    assert.equal(readFileSync(outsideFile, "utf8"), "outside remains unchanged");
    assert.deepEqual(await guard.capture(root), initial); assert.deepEqual(await guard.captureDependencies(modules), dependencyInitial);
    passed = true;
  } finally {
    if (junction && existsSync(junction)) unlinkSync(junction);
    if (passed) run.cleanup(); else console.log("Retained project-dependencies fixture:", path.basename(run.root));
  }
});
