import { createHash } from "node:crypto";
import type { Project, ProjectWorkspacesReport, WorkspacePackage } from "../../shared/contracts.js";
import { PROJECT_ENTRY_LIMIT } from "../../shared/project-limits.js";
import type { CapturedFile, CapturedTree, WindowsFileGuard } from "../../../validation/windows-file-guard.js";
import { validWritableSubdirectory } from "../../../validation/project-tool-policy.js";

const manifestLimit = 128 * 1024;
const dependencyFields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const foreignManagers = ["pnpm-lock.yaml", "pnpm-workspace.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
const protectedNames = new Set([".git", ".codex", ".agents", ".ssh", ".aws", ".azure", ".kube", ".gnupg", ".npmrc", ".pypirc", ".git-credentials", "credentials.json", "node_modules"]);
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
type Index = { rootIdentity: string; files: Map<string, CapturedFile> };
class WorkspaceIssue extends Error {
  constructor(readonly code: string, readonly status: "unverified" | "unsupported" = "unverified") { super(code); }
}
function issue(code: string, status?: "unverified" | "unsupported"): never { throw new WorkspaceIssue(code, status); }
function failure(error: unknown): ProjectWorkspacesReport {
  return error instanceof WorkspaceIssue ? { status: error.status, packages: [], code: error.code }
    : { status: "unverified", packages: [], code: "WORKSPACE_CAPTURE_REFUSED" };
}
function protectedPart(part: string) {
  const lower = part.toLowerCase();
  return protectedNames.has(lower) || lower === ".env" || lower.startsWith(".env.") ||
    /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)|\.(?:pem|key|p12|pfx|keystore)$/.test(lower);
}
function relativePath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length < 512 && value.split("/").every(part =>
    part.length > 0 && part.length <= 255 && part !== "." && part !== ".." && part === part.trim() && !part.endsWith(".") &&
    !/[\\:\x00-\x1f\x7f<>"|?*]/.test(part) && !/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));
}
function literalWorkspace(value: unknown): value is string {
  return relativePath(value) && `${value}/package.json`.length < 512 && !/[\[\]{}()!]/.test(value) &&
    value.split("/").every(part => !protectedPart(part));
}
function index(captured: CapturedTree): Index {
  if (!captured || !Array.isArray(captured.files) || !Array.isArray(captured.excluded) ||
    captured.files.length + captured.excluded.length > PROJECT_ENTRY_LIMIT || typeof captured.rootIdentity !== "string" ||
    !/^[a-f0-9]{40}$/.test(captured.rootIdentity)) issue("WORKSPACE_CAPTURE_INVALID");
  const files = new Map<string, CapturedFile>();
  const entries = new Map<string, { relative: string; kind: "directory" | "file" | "excluded" }>();
  function record(relative: string, kind: "file" | "excluded") {
    const parts = relative.split("/");
    for (let count = 1; count <= parts.length; count++) {
      const current = parts.slice(0, count).join("/"), key = current.toLowerCase(), previous = entries.get(key);
      const currentKind = count === parts.length ? kind : "directory";
      if (previous && (currentKind !== "directory" || previous.kind !== "directory" || previous.relative !== current)) issue("WORKSPACE_CAPTURE_INVALID");
      entries.set(key, { relative: current, kind: currentKind });
    }
    // Native traversal also counts directories. Even this lower bound, derived
    // from visible paths, must fit the current tier; empty dirs remain native-owned.
    if (entries.size > PROJECT_ENTRY_LIMIT) issue("WORKSPACE_CAPTURE_INVALID");
  }
  for (const file of captured.files) {
    if (!file || !relativePath(file.relative) || file.relative.split("/").some(protectedPart) ||
      typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256) || !["text", "binary"].includes(file.kind) ||
      typeof file.base64 !== "string" || file.base64.length > Math.ceil(1024 * 1024 / 3) * 4) issue("WORKSPACE_CAPTURE_INVALID");
    record(file.relative, "file"); files.set(file.relative.toLowerCase(), file);
  }
  for (const relative of captured.excluded) {
    if (!relativePath(relative)) issue("WORKSPACE_CAPTURE_INVALID");
    const parts = relative.split("/");
    if (!protectedPart(parts.at(-1)!) || parts.slice(0, -1).some(protectedPart)) issue("WORKSPACE_CAPTURE_INVALID");
    record(relative, "excluded");
  }
  return { files, rootIdentity: captured.rootIdentity };
}
function manifest(file: CapturedFile): Record<string, unknown> {
  if (file.kind !== "text" || file.base64.length > Math.ceil(manifestLimit / 3) * 4) issue("WORKSPACE_MANIFEST_INVALID");
  try {
    const bytes = Buffer.from(file.base64, "base64");
    if (bytes.length > manifestLimit || bytes.toString("base64") !== file.base64 || hash(bytes) !== file.sha256) issue("WORKSPACE_MANIFEST_INVALID");
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!object(value)) issue("WORKSPACE_MANIFEST_INVALID");
    for (const field of ["scripts", ...dependencyFields]) {
      const declarations = value[field];
      if (Object.hasOwn(value, field) && (!object(declarations) || !Object.values(declarations).every(item => typeof item === "string"))) issue("WORKSPACE_MANIFEST_INVALID");
    }
    return value;
  } catch { issue("WORKSPACE_MANIFEST_INVALID"); }
}
function npmManager(value: unknown) {
  if (typeof value !== "string" || value.length > 256) return false;
  const match = /^npm@(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  return !!match && match.slice(1, 4).every(part => Number.isSafeInteger(Number(part))) &&
    !match[4]?.split(".").some(part => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"));
}
function requireNpm(value: Record<string, unknown>, prefix: string, source: Index) {
  if (Object.hasOwn(value, "packageManager") && !npmManager(value.packageManager) ||
    foreignManagers.some(name => source.files.has((prefix + name).toLowerCase()))) issue("WORKSPACE_MANAGER_UNSUPPORTED", "unsupported");
}
function packageName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(value) &&
    value.split("/").every(part => part !== "." && part !== ".." && !part.endsWith(".") && part !== "node_modules" && part !== "__proto__");
}
function revision(source: Index, manifests: CapturedFile[]) {
  return hash(JSON.stringify({ version: 1, rootIdentity: source.rootIdentity,
    manifests: manifests.map(file => [file.relative, file.sha256]).sort((a, b) => compare(a[0]!, b[0]!)) }));
}

export function parseProjectWorkspaces(captured: CapturedTree): ProjectWorkspacesReport {
  try {
    const source = index(captured), rootFile = source.files.get("package.json");
    if (!rootFile) issue("WORKSPACE_MANIFEST_MISSING");
    const root = manifest(rootFile), manifests = [rootFile];
    if (!Object.hasOwn(root, "workspaces")) return { status: "not-workspace", packages: [], sourceRevision: revision(source, manifests) };
    if (!Array.isArray(root.workspaces) || root.workspaces.length > PROJECT_ENTRY_LIMIT) issue("WORKSPACE_DECLARATION_UNSUPPORTED", "unsupported");
    if (root.workspaces.length === 0) issue("WORKSPACE_DECLARATION_EMPTY", "unsupported");
    requireNpm(root, "", source);
    const paths: string[] = [];
    for (const value of root.workspaces) {
      if (!literalWorkspace(value)) issue("WORKSPACE_PATH_UNSUPPORTED", "unsupported");
      const normalized = value.toLowerCase();
      if (paths.some(previous => previous === normalized || previous.startsWith(normalized + "/") || normalized.startsWith(previous + "/"))) issue("WORKSPACE_PATH_AMBIGUOUS", "unsupported");
      paths.push(normalized);
    }
    const packages: WorkspacePackage[] = [], names = new Set<string>();
    for (const relative of paths) {
      const file = source.files.get(`${relative}/package.json`);
      if (!file) issue("WORKSPACE_PACKAGE_UNVERIFIED");
      const value = manifest(file);
      if (Object.hasOwn(value, "workspaces")) issue("WORKSPACE_NESTED_UNSUPPORTED", "unsupported");
      requireNpm(value, relative + "/", source);
      if (!packageName(value.name)) issue("WORKSPACE_PACKAGE_NAME_INVALID");
      if (names.has(value.name)) issue("WORKSPACE_PACKAGE_DUPLICATE", "unsupported");
      names.add(value.name); manifests.push(file);
      const scripts = object(value.scripts) ? value.scripts : {};
      packages.push({ relative: file.relative.slice(0, file.relative.lastIndexOf("/")), name: value.name,
        hasTest: Object.hasOwn(scripts, "test") && typeof scripts.test === "string" && scripts.test.trim().length > 0,
        hasDeclaredDependencies: dependencyFields.some(field => { const declarations = value[field]; return object(declarations) && Object.keys(declarations).length > 0; }) });
    }
    packages.sort((a, b) => compare(a.relative, b.relative));
    return { status: "available", packages, sourceRevision: revision(source, manifests) };
  } catch (error) { return failure(error); }
}

// Both PowerShell and npm.cmd interpret the command line. This execution tier
// deliberately supports only a literal ASCII path with no quoting or expansion;
// wider paths remain valid for read-only discovery and historical selections.
export function workspaceTestCommand(relative: string): string {
  if (!validWritableSubdirectory(relative, "") || !/^[A-Za-z0-9._/-]+$/.test(relative)) {
    throw new Error("WORKSPACE_EXECUTION_UNSUPPORTED");
  }
  return `npm.cmd run test --workspace=./${relative}; exit $LASTEXITCODE`;
}

export function assertWorkspaceExecutionSupported(captured: CapturedTree, relative: string): void {
  try {
    workspaceTestCommand(relative);
    const report = parseProjectWorkspaces(captured);
    if (report.status !== "available" || !report.packages.some(value => value.relative === relative && value.hasTest)) {
      throw new Error("WORKSPACE_EXECUTION_UNSUPPORTED");
    }
    const source = index(captured), rootFile = source.files.get("package.json");
    if (!rootFile) throw new Error("WORKSPACE_EXECUTION_UNSUPPORTED");
    const root = manifest(rootFile);
    // npm resolves the explicit workspace map as a whole. Until workspace-aware
    // dependency capture/resolution is supported, none of those manifests may
    // declare dependencies; no install or network operation is implied here.
    if (dependencyFields.some(field => { const declarations = root[field]; return object(declarations) && Object.keys(declarations).length > 0; }) ||
      report.packages.some(value => value.hasDeclaredDependencies) ||
      captured.excluded.some(value => value.split("/").at(-1)!.toLowerCase() === "node_modules")) {
      throw new Error("WORKSPACE_EXECUTION_UNSUPPORTED");
    }
  } catch { throw new Error("WORKSPACE_EXECUTION_UNSUPPORTED"); }
}

export async function inspectProjectWorkspaces(project: Project,
  guard: Pick<WindowsFileGuard, "capture" | "rootIdentity">): Promise<ProjectWorkspacesReport> {
  try {
    const captured = await guard.capture(project.path), first = parseProjectWorkspaces(captured);
    if (first.status !== "available" && first.status !== "not-workspace") return first;
    if (await guard.rootIdentity(project.path) !== captured.rootIdentity) issue("WORKSPACE_PROJECT_CHANGED");
    const final = await guard.capture(project.path), report = parseProjectWorkspaces(final);
    if (final.rootIdentity !== captured.rootIdentity || await guard.rootIdentity(project.path) !== captured.rootIdentity) issue("WORKSPACE_PROJECT_CHANGED");
    if (report.status !== first.status || report.sourceRevision !== first.sourceRevision) issue("WORKSPACE_METADATA_CHANGED");
    // This is an observation of captured manifests, never a future execution grant.
    return first;
  } catch (error) { return failure(error); }
}
