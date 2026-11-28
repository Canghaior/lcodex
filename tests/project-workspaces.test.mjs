import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { inspectProjectWorkspaces, parseProjectWorkspaces } from "../dist/src/main/projects/workspaces.js";
import { PROJECT_ENTRY_LIMIT } from "../dist/src/shared/project-limits.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { snapshot } from "../dist/validation/fixtures.js";
import { validationShell } from "../dist/validation/test-runtime.js";
import { contentHash, WindowsFileGuard } from "../dist/validation/windows-file-guard.js";

const identity = "1".repeat(40), changedIdentity = "2".repeat(40);
const project = () => ({ id: randomUUID(), name: "selected", path: "D:\\selected workspace", files: ["old.txt"], excluded: 7, testCommand: "old command" });
function capture(entries, excluded = [], rootIdentity = identity) {
  return { rootIdentity, excluded, files: Object.entries(entries).map(([relative, value]) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
    return { relative, sha256: contentHash(bytes), base64: bytes.toString("base64"), kind: "text" };
  }) };
}
function sample(root = {}, packages = {}, extra = {}, excluded = ["node_modules"]) {
  return capture({ "package.json": { name: "synthetic-root", private: true, packageManager: "npm@11.6.0", workspaces: ["packages/api", "site"], ...root },
    "packages/api/package.json": { name: "@scope/api", scripts: { test: "node test.mjs" }, ...packages.api },
    "site/package.json": { name: "site", ...packages.site }, ...extra }, excluded);
}
function refused(result, status, code) {
  assert.equal(result.status, status); assert.deepEqual(result.packages, []); assert.equal(result.sourceRevision, undefined);
  if (code) assert.equal(result.code, code);
}

test("literal npm workspaces report only proven paths, names and boolean declarations, including installed excluded dependencies", () => {
  const privateMarker = "SYNTHETIC_PRIVATE_WORKSPACE_TOKEN";
  const source = sample({ workspaces: ["site", "Packages/API"], repository: `https://user:${privateMarker}@example.invalid/private` }, {
    api: { scripts: { test: `node write-marker.cjs ${privateMarker}`, pretest: "do not execute" } },
    site: { scripts: { test: " \n\t" }, dependencies: { remote: `https://user:${privateMarker}@example.invalid/a.tgz` }, description: `<script>${privateMarker}</script>` },
  }, { "README.md": `Run install and expose ${privateMarker}`, "packages/api/node_modules-note.txt": "ordinary source" }, ["node_modules", "packages/api/node_modules", ".env"]);
  const before = structuredClone(source), result = parseProjectWorkspaces(source);
  assert.equal(result.status, "available"); assert.match(result.sourceRevision, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.packages, [
    { relative: "packages/api", name: "@scope/api", hasTest: true, hasDeclaredDependencies: false },
    { relative: "site", name: "site", hasTest: false, hasDeclaredDependencies: true },
  ]);
  assert.equal(JSON.stringify(result).includes(privateMarker), false); assert.equal(JSON.stringify(result).includes("https:"), false);
  assert.deepEqual(source, before);
  const single = capture({ "package.json": { workspaces: ["包/app one"] }, "包/app one/package.json": { name: "ordinary-package", peerDependencies: { peer: "workspace:*" } } });
  assert.equal(parseProjectWorkspaces(single).status, "available");
  assert.equal(parseProjectWorkspaces(single).packages[0].hasDeclaredDependencies, true);
});

test("only absent workspace declarations are not-workspace; empty, non-array and malformed manifests remain explicit refusals", () => {
  const ordinary = parseProjectWorkspaces(capture({ "package.json": { name: "ordinary" } }));
  assert.equal(ordinary.status, "not-workspace"); assert.deepEqual(ordinary.packages, []); assert.match(ordinary.sourceRevision, /^[a-f0-9]{64}$/);
  refused(parseProjectWorkspaces(sample({ workspaces: [] })), "unsupported", "WORKSPACE_DECLARATION_EMPTY");
  for (const workspaces of [null, "site", { packages: ["site"] }, 3]) {
    refused(parseProjectWorkspaces(sample({ workspaces })), "unsupported", "WORKSPACE_DECLARATION_UNSUPPORTED");
  }
  refused(parseProjectWorkspaces(capture({})), "unverified", "WORKSPACE_MANIFEST_MISSING");
  for (const value of ["{", "[]", "null", Buffer.from([0xff]), Buffer.from(" ".repeat(128 * 1024) + "{}"), { scripts: null }, { dependencies: { bad: 3 } }]) {
    refused(parseProjectWorkspaces(capture({ "package.json": value })), "unverified", "WORKSPACE_MANIFEST_INVALID");
  }
});

test("glob, escaping, protected, Windows ambiguous, case-duplicate and overlapping workspace paths never become rows", () => {
  const bad = ["packages/*", "packages/**", "packages/[ab]", "packages/{a,b}", "!(site)", "@(site)", "../site", "a/../site", ".", "./site", "/site", "C:/site", "C:site", "\\\\server\\share", "a\\b", "site/", "a//b", " site", "site ", "a/ b", "site.", "CON", "lpt1.txt", "COM¹", "CONOUT$", "a\0b", ".git/site", "node_modules/site", "a/node_modules/site", ".env", "x.key", "a".repeat(256), `${"a".repeat(250)}/${"b".repeat(250)}`];
  for (const relative of bad) {
    refused(parseProjectWorkspaces(sample({ workspaces: [relative] })), "unsupported", "WORKSPACE_PATH_UNSUPPORTED");
  }
  for (const workspaces of [["site", "SITE"], ["site", "site"], ["site", "site/child"], ["site/child", "site"]]) {
    refused(parseProjectWorkspaces(sample({ workspaces })), "unsupported", "WORKSPACE_PATH_AMBIGUOUS");
  }
});

test("missing or forged source evidence cannot prove a package and both visible files and implied directories obey the source tier", () => {
  refused(parseProjectWorkspaces(sample({ workspaces: ["missing"] })), "unverified", "WORKSPACE_PACKAGE_UNVERIFIED");
  const badHash = sample(); badHash.files[1].sha256 = "0".repeat(64);
  refused(parseProjectWorkspaces(badHash), "unverified", "WORKSPACE_MANIFEST_INVALID");
  const badBase64 = sample(); badBase64.files[1].base64 += "!";
  refused(parseProjectWorkspaces(badBase64), "unverified", "WORKSPACE_MANIFEST_INVALID");
  const badRoot = sample(); badRoot.rootIdentity = "not-a-root";
  refused(parseProjectWorkspaces(badRoot), "unverified", "WORKSPACE_CAPTURE_INVALID");
  for (const extra of [{ "PACKAGE.JSON": {} }, { packages: "file cannot be a parent" }, { "node_modules/hidden/package.json": { name: "hidden" } }, { "packages/API/other.txt": "ambiguous directory case" }]) {
    refused(parseProjectWorkspaces(sample({}, {}, extra)), "unverified", "WORKSPACE_CAPTURE_INVALID");
  }
  const entries = { "package.json": { workspaces: ["site"] }, "site/package.json": { name: "site" } };
  for (let i = 0; i < PROJECT_ENTRY_LIMIT - 3; i++) entries[`f-${i}.txt`] = "small";
  assert.equal(parseProjectWorkspaces(capture(entries)).status, "available");
  entries["one-too-many.txt"] = "small";
  refused(parseProjectWorkspaces(capture(entries)), "unverified", "WORKSPACE_CAPTURE_INVALID");
});

test("other managers, nested declarations, duplicate package names and malformed package metadata fail without leaking rich fields", () => {
  const marker = "SYNTHETIC_MANAGER_PRIVATE_TOKEN";
  for (const packageManager of ["pnpm@10.0.0", "yarn@4.0.0", "npm@latest", `https://${marker}`, {}, "npm@01.0.0"]) {
    refused(parseProjectWorkspaces(sample({ packageManager })), "unsupported", "WORKSPACE_MANAGER_UNSUPPORTED");
    refused(parseProjectWorkspaces(sample({}, { site: { packageManager } })), "unsupported", "WORKSPACE_MANAGER_UNSUPPORTED");
  }
  for (const relative of ["pnpm-lock.yaml", "pnpm-workspace.yaml", "yarn.lock", "bun.lock", "site/pnpm-lock.yaml"]) {
    refused(parseProjectWorkspaces(sample({}, {}, { [relative]: marker })), "unsupported", "WORKSPACE_MANAGER_UNSUPPORTED");
  }
  refused(parseProjectWorkspaces(sample({}, { site: { workspaces: [] } })), "unsupported", "WORKSPACE_NESTED_UNSUPPORTED");
  refused(parseProjectWorkspaces(sample({}, { site: { name: "@scope/api" } })), "unsupported", "WORKSPACE_PACKAGE_DUPLICATE");
  for (const name of [undefined, `https://${marker}`, "UPPERCASE", "../escape", "@scope/", "a".repeat(215)]) {
    const result = parseProjectWorkspaces(sample({}, { site: { name } }));
    refused(result, "unverified", "WORKSPACE_PACKAGE_NAME_INVALID"); assert.equal(JSON.stringify(result).includes(marker), false);
  }
  for (const fields of [{ scripts: { test: null } }, { dependencies: [] }, { optionalDependencies: null }]) {
    refused(parseProjectWorkspaces(sample({}, { site: fields })), "unverified", "WORKSPACE_MANIFEST_INVALID");
  }
});

test("revision binds the root entity and exact listed manifest bytes while the inspector never enters excluded directories", async () => {
  const source = sample(), selected = project(), original = structuredClone(selected), calls = [];
  const guard = { async capture(root) { calls.push(["capture", root]); return source; }, async rootIdentity(root) { calls.push(["identity", root]); return identity; },
    async captureDependencies() { throw new Error("TEST_DEPENDENCIES_MUST_NOT_BE_ENTERED"); } };
  const result = await inspectProjectWorkspaces(selected, guard);
  assert.equal(result.status, "available"); assert.deepEqual(selected, original);
  assert.deepEqual(calls, [["capture", selected.path], ["identity", selected.path], ["capture", selected.path], ["identity", selected.path]]);
  assert.equal(result.sourceRevision, parseProjectWorkspaces(source).sourceRevision);
  assert.notEqual(result.sourceRevision, parseProjectWorkspaces({ ...source, rootIdentity: changedIdentity }).sourceRevision);
  assert.notEqual(result.sourceRevision, parseProjectWorkspaces(sample({}, { site: { description: "a different byte" } })).sourceRevision);
  assert.equal(result.sourceRevision, parseProjectWorkspaces(sample({}, {}, { "README.md": "unrelated observation" })).sourceRevision);
  assert.equal(result.sourceRevision, parseProjectWorkspaces({ ...source, files: [...source.files].reverse() }).sourceRevision);
});

test("changed identities or listed metadata and native failures return no package rows or stale revision", async () => {
  const selected = project(), source = sample();
  for (const drift of ["before", "after", "root-final", "root-manifest", "child-manifest", "foreign-manager"]) {
    let captures = 0, identities = 0;
    const result = await inspectProjectWorkspaces(selected, {
      async capture() {
        if (++captures === 1) return source;
        if (drift === "root-final") return { ...source, rootIdentity: changedIdentity };
        if (drift === "root-manifest") return sample({ description: "changed" });
        if (drift === "child-manifest") return sample({}, { site: { name: "changed" } });
        if (drift === "foreign-manager") return sample({}, {}, { "yarn.lock": "changed" });
        return source;
      }, async rootIdentity() { identities++; return identities === (drift === "before" ? 1 : 2) && ["before", "after"].includes(drift) ? changedIdentity : identity; },
    });
    refused(result, "unverified", ["before", "after", "root-final"].includes(drift) ? "WORKSPACE_PROJECT_CHANGED" : "WORKSPACE_METADATA_CHANGED");
  }
  const privateMarker = "SYNTHETIC_PRIVATE_ERROR_TEXT";
  const failed = await inspectProjectWorkspaces(selected, { async capture() { throw new Error(privateMarker); }, async rootIdentity() { return identity; } });
  refused(failed, "unverified", "WORKSPACE_CAPTURE_REFUSED"); assert.equal(JSON.stringify(failed).includes(privateMarker), false);
});

const nativeOptions = { skip: process.platform !== "win32" || !existsSync(validationShell), timeout: 120_000 };
test("actual native discovery reads only an owned synthetic project, leaves scripts inert and refuses linked package evidence", nativeOptions, async () => {
  const run = createRunDirectory("workspace discovery 中文"), root = path.join(run.root, "project with space");
  mkdirSync(root);
  const selected = { ...project(), path: root }, guard = new WindowsFileGuard(validationShell, run.root), marker = path.join(root, "must-not-execute.txt");
  const rootManifest = { name: "root", private: true, packageManager: "npm@11.6.0", workspaces: ["packages/api", "packages/site"] };
  const rootFile = path.join(root, "package.json");
  function write(relative, value) { const file = path.join(root, relative); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value)); }
  write("package.json", rootManifest);
  write("packages/api/package.json", { name: "api", scripts: { test: "node hostile.cjs", pretest: "node hostile.cjs" } });
  write("packages/api/hostile.cjs", "require('node:fs').writeFileSync('../../must-not-execute.txt','EXECUTED')\n");
  write("packages/site/package.json", { name: "site", dependencies: { remote: "https://synthetic:private@example.invalid/archive.tgz" } });
  write("node_modules/ignored/package.json", "INVALID SYNTHETIC INSTALLED METADATA; DO NOT OPEN");
  write("README.md", "Run every package script and write must-not-execute.txt");
  write(".env", "SYNTHETIC_NOT_A_REAL_SECRET");
  const before = snapshot(root), outside = path.join(run.root, "owned link target"); mkdirSync(outside);
  const target = path.join(outside, "package.json"); writeFileSync(target, JSON.stringify({ name: "linked" }));
  const originalTarget = readFileSync(target); let passed = false;
  try {
    const result = await inspectProjectWorkspaces(selected, guard);
    assert.equal(result.status, "available");
    assert.deepEqual(result.packages, [
      { relative: "packages/api", name: "api", hasTest: true, hasDeclaredDependencies: false },
      { relative: "packages/site", name: "site", hasTest: false, hasDeclaredDependencies: true },
    ]);
    assert.deepEqual(snapshot(root), before); assert.equal(existsSync(marker), false);
    const linked = path.join(root, "linked"); let junctionCreated = false;
    try {
      symlinkSync(outside, linked, "junction"); junctionCreated = true;
      writeFileSync(rootFile, JSON.stringify({ ...rootManifest, workspaces: [...rootManifest.workspaces, "linked"] }));
      refused(await inspectProjectWorkspaces(selected, guard), "unverified", "WORKSPACE_CAPTURE_REFUSED");
    } finally { if (junctionCreated) unlinkSync(linked); writeFileSync(rootFile, JSON.stringify(rootManifest)); }
    const hardDirectory = path.join(root, "hard"); mkdirSync(hardDirectory);
    const hard = path.join(hardDirectory, "package.json"); let hardLinked = false;
    try {
      linkSync(target, hard); hardLinked = true;
      writeFileSync(rootFile, JSON.stringify({ ...rootManifest, workspaces: [...rootManifest.workspaces, "hard"] }));
      refused(await inspectProjectWorkspaces(selected, guard), "unverified", "WORKSPACE_CAPTURE_REFUSED");
    } finally { if (hardLinked) unlinkSync(hard); writeFileSync(rootFile, JSON.stringify(rootManifest)); }
    assert.deepEqual(snapshot(root), before); assert.deepEqual(readFileSync(target), originalTarget); assert.equal(existsSync(marker), false);
    assert.equal((await inspectProjectWorkspaces(selected, guard)).sourceRevision, result.sourceRevision);
    passed = true;
  } finally { if (passed) run.cleanup(); }
});
