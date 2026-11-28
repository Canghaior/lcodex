import { createHash } from "node:crypto";
import type { CapturedFile, CapturedTree, WindowsFileGuard } from "../../../validation/windows-file-guard.js";
import type { Project, ProjectCommandSuggestion, ProjectHealthReport, ProjectHealthSource } from "../../shared/contracts.js";
import { PROJECT_ENTRY_LIMIT } from "../../shared/project-limits.js";

const scriptNames = ["test", "test:unit", "check", "typecheck", "lint", "build"] as const;
const documents = ["readme.md", "readme.txt", "readme", "agents.md"] as const;
const lockManagers = new Map<string, "npm" | "pnpm" | "yarn" | "bun">([
  ["package-lock.json", "npm"], ["npm-shrinkwrap.json", "npm"], ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"],
]);
const dependencyFields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const stringMap = (value: unknown): value is Record<string, string> => object(value) && Object.values(value).every(item => typeof item === "string");
const source = (file: CapturedFile): ProjectHealthSource => ({ relative: file.relative, sha256: file.sha256 });
const text = (file: CapturedFile) => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(file.base64, "base64"));

function declaredPackageManager(value: unknown): "npm" | "pnpm" | "yarn" | "bun" | undefined {
  if (typeof value !== "string" || value.length > 512) return undefined;
  const match = /^(npm|pnpm|yarn|bun)@(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match || match[5]?.split(".").some(part => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"))) return undefined;
  return match[1] as "npm" | "pnpm" | "yarn" | "bun";
}

function manifestValue(file: CapturedFile | undefined): Record<string, unknown> | undefined {
  if (!file || file.kind !== "text") return undefined;
  try {
    const value: unknown = JSON.parse(text(file));
    if (!object(value) || value.scripts !== undefined && !stringMap(value.scripts) ||
      dependencyFields.some(field => value[field] !== undefined && !stringMap(value[field])) ||
      value.engines !== undefined && (!object(value.engines) || value.engines.node !== undefined && typeof value.engines.node !== "string") ||
      value.packageManager !== undefined && typeof value.packageManager !== "string") return undefined;
    if (Object.hasOwn(value, "workspaces")) {
      const workspaces = value.workspaces;
      const packages = object(workspaces) ? workspaces.packages : workspaces;
      if (!Array.isArray(packages) || !packages.every(item => typeof item === "string")) return undefined;
    }
    return value;
  } catch { return undefined; }
}

// Only complete, simple command lines are evidence. Prose, flags, command chains,
// script bodies and document instructions never become an executable command.
function documentedScript(raw: string): typeof scriptNames[number] | undefined {
  if (raw.length > 160) return undefined;
  let line = raw.trim();
  if (line.startsWith("`") && line.endsWith("`") && !line.startsWith("``")) line = line.slice(1, -1).trim();
  const match = /^(?:npm|npm\.cmd)[ \t]+(test|run[ \t]+(?:test|test:unit|check|typecheck|lint|build))(?:[ \t]*;[ \t]*exit[ \t]+\$LASTEXITCODE)?$/.exec(line);
  if (!match) return undefined;
  const name = match[1]!.replace(/^run[ \t]+/, "");
  return scriptNames.find(script => script === name);
}

export function parseProjectHealth(projectId: string, captured: CapturedTree): ProjectHealthReport {
  // The native guard owns path/handle and byte-integrity checks. Reject an
  // ambiguous adapter response too, rather than choosing a manifest by order.
  if (captured.files.length + captured.excluded.length > PROJECT_ENTRY_LIMIT || captured.excluded.some(item => typeof item !== "string")) throw new Error("GUARD_CAPTURE_INVALID");
  const files = [...captured.files].sort((a, b) => compare(a.relative, b.relative));
  const byName = new Map<string, CapturedFile>();
  for (const file of files) {
    const key = file.relative.toLowerCase();
    if (byName.has(key)) throw new Error("GUARD_CAPTURE_INVALID");
    byName.set(key, file);
  }
  const excluded = [...captured.excluded].sort(compare);
  const sourceRevision = createHash("sha256").update(JSON.stringify({ files: files.map(file => [file.relative, file.kind, file.sha256]), excluded })).digest("hex");
  const manifestFile = byName.get("package.json"), manifest = manifestValue(manifestFile);
  const manifestState: ProjectHealthReport["manifest"] = !manifestFile ? "missing" : !manifest ? "invalid" : Object.hasOwn(manifest, "workspaces") ? "workspace" : "single-package";
  const lockfiles = files.filter(file => lockManagers.has(file.relative.toLowerCase())).map(file => file.relative);
  const managers = new Set(lockfiles.map(relative => lockManagers.get(relative.toLowerCase())!));
  const explicitManager = !!manifest && Object.hasOwn(manifest, "packageManager");
  const declaredManager = declaredPackageManager(manifest?.packageManager);
  if (declaredManager) managers.add(declaredManager);
  const managerConflict = managers.size > 1;
  const packageManager: ProjectHealthReport["packageManager"] = managerConflict ? "conflict" : explicitManager && !declaredManager ? "unknown" : [...managers][0] ?? "unknown";
  const scripts = manifest && stringMap(manifest.scripts) ? manifest.scripts : {};
  const scriptExists = (name: string) => Object.hasOwn(scripts, name) && !!scripts[name]?.trim();
  const npmSuggestions = manifestState === "single-package" && !managerConflict && (!explicitManager || declaredManager === "npm") &&
    (packageManager === "npm" || packageManager === "unknown");
  const suggestions: ProjectCommandSuggestion[] = npmSuggestions ? scriptNames.filter(scriptExists).map(name => ({
    name, command: name === "test" ? "npm.cmd test; exit $LASTEXITCODE" : `npm.cmd run ${name}; exit $LASTEXITCODE`,
    sources: [{ ...source(manifestFile!), field: `scripts.${name}` }],
  })) : [];
  const documentation: ProjectHealthSource[] = [];
  let documentScriptMissing = false;
  for (const name of documents) {
    const file = byName.get(name);
    if (!file || file.kind !== "text") continue;
    documentation.push(source(file));
    // A report never forwards document text. Bound parsing and evidence count
    // independently of the guard's larger complete-capture limits.
    const bytes = Buffer.from(file.base64, "base64");
    if (bytes.length > 128 * 1024) continue;
    const lines = text(file).split(/\r?\n/);
    const seen = new Set<string>();
    for (let index = 0; index < Math.min(lines.length, 4096); index++) {
      const script = documentedScript(lines[index]!);
      if (!script || seen.has(script)) continue;
      seen.add(script);
      if (manifestState === "single-package" && !scriptExists(script)) documentScriptMissing = true;
      const suggestion = suggestions.find(item => item.name === script);
      if (suggestion) suggestion.sources.push({ ...source(file), line: index + 1 });
    }
  }
  const hasDependencies = manifest && dependencyFields.some(field => object(manifest[field]) && Object.keys(manifest[field]).length > 0);
  // Exclusion happens before stat in the guard: this is an entry indicator,
  // not proof that a dependency directory is ordinary, complete or runnable.
  const dependencyEntry = excluded.some(relative => relative.toLowerCase() === "node_modules");
  const dependencyState: ProjectHealthReport["dependencyState"] = dependencyEntry ? "found-unverified" : manifestState !== "single-package" ? "unknown" :
    !hasDependencies ? "not-declared" : packageManager === "npm" || !explicitManager && packageManager === "unknown" ? "missing" : "unknown";
  const typeScript = files.some(file => file.kind === "text" && (/\.(?:ts|tsx|mts|cts)$/i.test(file.relative) || /^tsconfig(?:\.[a-z0-9_-]+)?\.json$/i.test(file.relative)));
  const javaScript = !!manifest || files.some(file => file.kind === "text" && /\.(?:js|jsx|mjs|cjs)$/i.test(file.relative));
  const engines = manifest?.engines;
  const node = object(engines) ? engines.node : undefined;
  const nodeRequirement = typeof node === "string" && node.trim().length > 0 && node.length <= 120 && /^[0-9xXvV*<>=~^| .+-]+$/.test(node) ? node.trim() : undefined;
  return {
    projectId, sourceRevision, projectKind: typeScript ? "typescript" : javaScript ? "javascript" : "unknown",
    manifest: manifestState, packageManager, dependencyState, files: files.length, excluded: excluded.length, lockfiles, documentation, suggestions,
    warnings: [...(managerConflict ? ["package-manager-conflict" as const] : []), ...(documentScriptMissing ? ["document-script-missing" as const] : [])],
    ...(nodeRequirement ? { nodeRequirement } : {}),
  };
}

export async function inspectProjectHealth(project: Project, guard: Pick<WindowsFileGuard, "capture">): Promise<ProjectHealthReport> {
  // This is the only project access. Propagate refusal/limits verbatim; never
  // turn an unreadable project into a successful empty or missing report.
  return parseProjectHealth(project.id, await guard.capture(project.path));
}
