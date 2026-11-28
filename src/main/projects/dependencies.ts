import { createHash } from "node:crypto";
import path from "node:path";
import type { DependencyCheck, DependencyReport, Project } from "../../shared/contracts.js";
import { PROJECT_ENTRY_LIMIT } from "../../shared/project-limits.js";
import type { CapturedFile, CapturedTree, WindowsFileGuard } from "../../../validation/windows-file-guard.js";

const fields = [["dependencies", "runtime"], ["devDependencies", "development"], ["optionalDependencies", "optional"], ["peerDependencies", "peer"]] as const;
const npmLocks = ["package-lock.json", "npm-shrinkwrap.json"];
const otherLocks = ["pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
const hashPattern = /^[a-f0-9]{64}$/, rootPattern = /^[a-f0-9]{40}$/;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
const own = (value: Record<string, unknown>, key: string) => Object.hasOwn(value, key) ? value[key] : undefined;
type Declaration = { name: string; kind: DependencyCheck["kind"]; spec: string; supported: boolean };
type Indexed = { files: Map<string, CapturedFile>; identity: string; evidence: unknown };
type Plan = { source: Indexed; declarations: Declaration[]; packages: Record<string, unknown>; hasDirectory: boolean };

class InspectionIssue extends Error {
  constructor(readonly code: string, readonly status: "unsupported" | "unverified" = "unverified") { super(code); }
}
function issue(code: string, status?: "unsupported" | "unverified"): never { throw new InspectionIssue(code, status); }
function failure(error: unknown): DependencyReport {
  return error instanceof InspectionIssue ? { status: error.status, entries: [], code: error.code }
    : { status: "unverified", entries: [], code: "DEPENDENCY_CAPTURE_REFUSED" };
}
function validPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length < 512 && value.split("/").every(part =>
    !!part && part !== "." && part !== ".." && !/[\\:\x00-\x1f]/.test(part));
}
function index(tree: CapturedTree, limit: number): Indexed {
  if (!tree || !Array.isArray(tree.files) || !Array.isArray(tree.excluded) || tree.files.length + tree.excluded.length > limit ||
    typeof tree.rootIdentity !== "string" || !rootPattern.test(tree.rootIdentity) || tree.excluded.some(relative => !validPath(relative))) issue("DEPENDENCY_CAPTURE_INVALID");
  const files = new Map<string, CapturedFile>();
  for (const file of tree.files) {
    if (!file || !validPath(file.relative) || typeof file.sha256 !== "string" || !hashPattern.test(file.sha256) ||
      !["text", "binary"].includes(file.kind) || typeof file.base64 !== "string" || files.has(file.relative.toLowerCase())) issue("DEPENDENCY_CAPTURE_INVALID");
    files.set(file.relative.toLowerCase(), file);
  }
  const evidence = { rootIdentity: tree.rootIdentity, files: [...files.values()].sort((a, b) => compare(a.relative, b.relative)).map(file => [file.relative, file.kind, file.sha256]),
    excluded: [...tree.excluded].sort(compare) };
  return { files, identity: tree.rootIdentity, evidence };
}
function json(file: CapturedFile | undefined, limit: number): Record<string, unknown> | undefined {
  if (!file || file.kind !== "text" || file.base64.length > Math.ceil(limit / 3) * 4) return undefined;
  try {
    const bytes = Buffer.from(file.base64, "base64");
    if (bytes.length > limit || bytes.toString("base64") !== file.base64 || hash(bytes) !== file.sha256) return undefined;
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return object(value) ? value : undefined;
  } catch { return undefined; }
}
function packageName(value: string) {
  // A deliberately small normal npm name subset. Rejected strings never reach
  // a returned row or become paths; aliases, URLs and traversal are not followed.
  return value.length <= 214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(value) &&
    !value.split("/").some(part => part === "." || part === ".." || part.endsWith(".") || part === "node_modules" || part === "__proto__");
}
function validVersion(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 120) return false;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  return !!match && match.slice(1, 4).every(part => Number.isSafeInteger(Number(part))) &&
    !match[4]?.split(".").some(part => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"));
}
function exactVersion(value: unknown): value is string { return validVersion(value); }
function registrySpec(value: string) {
  if (!value || value.length > 120 || value !== value.trim()) return false;
  if (validVersion(value) || value === "*" || /^[~^]/.test(value) && validVersion(value.slice(1))) return true;
  // Recognize a bounded common numeric-range syntax, not a general npm resolver.
  // The report compares versions to lock records; it never claims range solving.
  const groups = value.split("||");
  return groups.length <= 4 && groups.every(group => {
    const tokens = group.trim().split(/\s+/);
    return tokens.length > 0 && tokens.length <= 8 && tokens.every(token => /^(?:[<>]=?|=)?(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){0,2}$/.test(token));
  });
}
function registryResolution(record: Record<string, unknown>) {
  if (!Object.hasOwn(record, "resolved")) return true;
  const resolved = record.resolved;
  if (typeof resolved !== "string" || resolved.length > 2048 || /^https:\/\/[^/@]+\/[^/]/.test(resolved) === false ||
    /[?#\\\x00-\x20\x7f]/.test(resolved) || /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(resolved)) return false;
  try {
    const url = new URL(resolved);
    return url.protocol === "https:" && !!url.hostname && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}
function declarations(manifest: Record<string, unknown>): Declaration[] {
  const result: Declaration[] = [];
  for (const [field, kind] of fields) {
    const values = own(manifest, field);
    if (values === undefined) continue;
    if (!object(values)) issue("DEPENDENCY_MANIFEST_INVALID");
    for (const [name, spec] of Object.entries(values)) {
      if (result.length >= 128) issue("DEPENDENCY_LIMIT", "unsupported");
      if (!packageName(name) || typeof spec !== "string" || spec.length > 2048) issue("DEPENDENCY_DECLARATION_UNSUPPORTED", "unsupported");
      result.push({ name, kind, spec, supported: registrySpec(spec) });
    }
  }
  for (const entry of result) if (result.some(other => other.name === entry.name && other.spec !== entry.spec)) entry.supported = false;
  return result.sort((a, b) => compare(a.name, b.name) || compare(a.kind, b.kind));
}
function makePlan(captured: CapturedTree): Plan | DependencyReport {
  const source = index(captured, PROJECT_ENTRY_LIMIT), manifestFile = source.files.get("package.json");
  if (!manifestFile) issue("DEPENDENCY_MANIFEST_MISSING");
  const manifest = json(manifestFile, 128 * 1024);
  if (!manifest) issue("DEPENDENCY_MANIFEST_INVALID");
  if (Object.hasOwn(manifest, "workspaces")) issue("DEPENDENCY_WORKSPACE_UNSUPPORTED", "unsupported");
  const manager = own(manifest, "packageManager");
  if (manager !== undefined && (typeof manager !== "string" || !manager.startsWith("npm@") || !exactVersion(manager.slice(4))) ||
    otherLocks.some(name => source.files.has(name))) issue("DEPENDENCY_MANAGER_UNSUPPORTED", "unsupported");
  const direct = declarations(manifest);
  if (!direct.length) return { status: "not-declared", entries: [], sourceRevision: hash(JSON.stringify({ source: source.evidence })) };
  const locks = npmLocks.filter(name => source.files.has(name));
  if (locks.length === 0) issue("DEPENDENCY_LOCK_MISSING");
  if (locks.length !== 1) issue("DEPENDENCY_LOCK_AMBIGUOUS", "unsupported");
  const lock = json(source.files.get(locks[0]!), 1024 * 1024);
  if (!lock) issue("DEPENDENCY_LOCK_INVALID");
  if (![2, 3].includes(Number(lock.lockfileVersion)) || typeof lock.lockfileVersion !== "number") issue("DEPENDENCY_LOCK_VERSION_UNSUPPORTED", "unsupported");
  const packages = own(lock, "packages");
  if (!object(packages) || Object.keys(packages).length > 8192) issue("DEPENDENCY_LOCK_INVALID");
  const root = own(packages, "");
  if (!object(root)) issue("DEPENDENCY_LOCK_INVALID");
  if (Object.hasOwn(root, "workspaces")) issue("DEPENDENCY_WORKSPACE_UNSUPPORTED", "unsupported");
  // Compare direct declarations exactly. Ignore script bodies, resolved URLs,
  // tarball integrity and unrelated metadata; none is executed or returned.
  for (const [field] of fields) {
    const left = own(manifest, field) === undefined ? {} : own(manifest, field), right = own(root, field) === undefined ? {} : own(root, field);
    if (!object(left) || !object(right) || JSON.stringify(Object.entries(left).sort(([a], [b]) => compare(a, b))) !==
      JSON.stringify(Object.entries(right).sort(([a], [b]) => compare(a, b)))) issue("DEPENDENCY_LOCK_DECLARATIONS_CHANGED");
  }
  return { source, declarations: direct, packages, hasDirectory: captured.excluded.some(name => name.toLowerCase() === "node_modules") };
}
function inspectRows(plan: Plan, installed: Indexed | undefined): DependencyCheck[] {
  return plan.declarations.map<DependencyCheck>(declaration => {
    const base = { name: declaration.name, kind: declaration.kind };
    if (!declaration.supported) return { ...base, state: "unsupported" };
    if (declaration.kind === "peer") return { ...base, state: "unverified" };
    const rawLock = own(plan.packages, `node_modules/${declaration.name}`);
    if (object(rawLock) && (rawLock.link !== undefined && rawLock.link !== false || !registryResolution(rawLock))) return { ...base, state: "unsupported" };
    const locked = object(rawLock) && exactVersion(rawLock.version) ? rawLock.version : undefined;
    const manifestFile = installed?.files.get(`${declaration.name}/package.json`.toLowerCase());
    if (!manifestFile) {
      if (declaration.kind === "optional") return { ...base, state: "not-installed-optional", ...(locked ? { expectedVersion: locked } : {}) };
      return { ...base, state: locked ? "missing" : "metadata-invalid", ...(locked ? { expectedVersion: locked } : {}) };
    }
    const manifest = json(manifestFile, 128 * 1024);
    if (!manifest || manifest.name !== declaration.name || !exactVersion(manifest.version) || !locked) return { ...base, state: "metadata-invalid", ...(locked ? { expectedVersion: locked } : {}) };
    return { ...base, state: manifest.version === locked ? "matches-lock" : "version-mismatch", expectedVersion: locked, installedVersion: manifest.version };
  });
}

// Pure report parser. Directory identity checks across sampling belong to the
// inspector below. A successful row is metadata agreement, not runnable code,
// complete transitive resolution, or verification of tarball integrity.
export function parseDirectDependencies(source: CapturedTree, dependencies?: CapturedTree): DependencyReport {
  try {
    const plan = makePlan(source);
    if ("status" in plan) return plan;
    if (plan.hasDirectory !== !!dependencies) issue("DEPENDENCY_CAPTURE_UNVERIFIED");
    const installed = dependencies ? index(dependencies, 8192) : undefined;
    if (dependencies?.excluded.length) issue("DEPENDENCY_CAPTURE_REFUSED");
    return { status: "checked", entries: inspectRows(plan, installed), sourceRevision: hash(JSON.stringify({ source: plan.source.evidence, dependencies: installed?.evidence ?? null })) };
  } catch (error) { return failure(error); }
}

export async function inspectDirectDependencies(project: Project,
  guard: Pick<WindowsFileGuard, "capture" | "captureDependencies" | "rootIdentity">): Promise<DependencyReport> {
  try {
    const captured = await guard.capture(project.path), first = index(captured, PROJECT_ENTRY_LIMIT);
    const initial = makePlan(captured);
    if (await guard.rootIdentity(project.path) !== first.identity) issue("DEPENDENCY_PROJECT_CHANGED");
    let dependencies: CapturedTree | undefined;
    if (!("status" in initial) && initial.hasDirectory) {
      const directory = path.join(project.path, "node_modules"), identity = await guard.rootIdentity(directory);
      if (!rootPattern.test(identity)) issue("DEPENDENCY_CAPTURE_INVALID");
      dependencies = await guard.captureDependencies(directory);
      const sampled = index(dependencies, 8192);
      if (sampled.identity !== identity || await guard.rootIdentity(directory) !== identity) issue("DEPENDENCY_DIRECTORY_CHANGED");
      if (dependencies.excluded.length) issue("DEPENDENCY_CAPTURE_REFUSED");
    }
    if (await guard.rootIdentity(project.path) !== first.identity) issue("DEPENDENCY_PROJECT_CHANGED");
    const final = index(await guard.capture(project.path), PROJECT_ENTRY_LIMIT);
    if (final.identity !== first.identity) issue("DEPENDENCY_PROJECT_CHANGED");
    if (hash(JSON.stringify(final.evidence)) !== hash(JSON.stringify(first.evidence))) issue("DEPENDENCY_METADATA_CHANGED");
    return parseDirectDependencies(captured, dependencies);
  } catch (error) { return failure(error); }
}
