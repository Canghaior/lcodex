import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { privatePath, readPrivate, writePrivate } from "../../../validation/private-files.js";
import { validWritableSubdirectory } from "../../../validation/project-tool-policy.js";
import { isObject } from "../../../validation/rpc.js";
import type { CapturedWriteScope } from "../../../validation/windows-file-guard.js";
import type { Project } from "../../shared/contracts.js";

export type WorkspaceChoice = { sourceRevision: string; rootIdentity: string; scope: CapturedWriteScope; name: string };
type ChoiceState = { revision: string; choice: WorkspaceChoice | null };
type ChoiceRecord = { version: 1; choiceId: string; projectBinding: string; generation: number; choice: WorkspaceChoice | null };
const reconcile = "WORKSPACE_SELECTION_RECONCILE_REQUIRED", changed = "WORKSPACE_SELECTION_CHANGED";
const maxBytes = 16 * 1024;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const exact = (value: Record<string, unknown>, fields: readonly string[]) => Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const uuid = (value: unknown): value is string => typeof value === "string" && value.length === 36 && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const hex = (value: unknown, length: number): value is string => typeof value === "string" && value.length === length && /^[a-f0-9]+$/.test(value);
function packageName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 214 && value === value.trim() &&
    /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(value) &&
    value.split("/").every(part => part !== "." && part !== ".." && !part.endsWith(".") && part !== "node_modules" && part !== "__proto__");
}
export function validWorkspaceChoice(value: unknown): value is WorkspaceChoice {
  return isObject(value) && exact(value, ["sourceRevision", "rootIdentity", "scope", "name"]) && hex(value.sourceRevision, 64) && hex(value.rootIdentity, 40) &&
    isObject(value.scope) && exact(value.scope, ["relative", "identity"]) && validWritableSubdirectory(value.scope.relative, "") &&
    hex(value.scope.identity, 40) && packageName(value.name);
}
function identity(directory: string, project: Project) {
  if (!uuid(project.id) || typeof project.path !== "string" || !path.isAbsolute(project.path) || project.path.includes("\0")) throw new Error(reconcile);
  const normalized = (value: string) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  const data = normalized(directory), root = normalized(project.path);
  const within = (base: string, candidate: string) => {
    const relative = path.relative(base, candidate);
    return !relative || relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };
  // This service writes only app-owned sidecars. It never inspects the project
  // filesystem or admits a storage directory overlapping the selected project.
  if (within(data, root) || within(root, data)) throw new Error(reconcile);
  const projectBinding = digest(JSON.stringify(["workspace-choice-v1", data, project.id, root]));
  return { projectBinding, filename: `projects/${project.id}.workspace-choice.json`,
    emptyRevision: digest(JSON.stringify(["workspace-choice-empty-v1", projectBinding])) };
}
function copyChoice(choice: WorkspaceChoice | null): WorkspaceChoice | null {
  return choice === null ? null : { sourceRevision: choice.sourceRevision, rootIdentity: choice.rootIdentity,
    scope: { relative: choice.scope.relative, identity: choice.scope.identity }, name: choice.name };
}
function visible(revision: string, choice: WorkspaceChoice | null): ChoiceState {
  return { revision, choice: copyChoice(choice) };
}

export class WorkspaceChoices {
  constructor(private readonly directory: string) {}

  private load(project: Project) {
    try {
      const location = identity(this.directory, project), file = privatePath(this.directory, location.filename);
      let record: ChoiceRecord | undefined;
      try {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error(reconcile);
      } catch (error) {
        if (isObject(error) && error.code === "ENOENT") return { ...location, revision: location.emptyRevision, record };
        throw error;
      }
      const bytes = readPrivate(this.directory, location.filename, maxBytes), value: unknown = JSON.parse(bytes);
      if (!isObject(value) || !exact(value, ["version", "choiceId", "projectBinding", "generation", "choice"]) || value.version !== 1 ||
        !uuid(value.choiceId) || value.projectBinding !== location.projectBinding || typeof value.generation !== "number" ||
        !Number.isSafeInteger(value.generation) || value.generation < 1 || value.choice !== null && !validWorkspaceChoice(value.choice)) throw new Error(reconcile);
      record = { version: 1, choiceId: value.choiceId, projectBinding: location.projectBinding, generation: value.generation, choice: copyChoice(value.choice) };
      return { ...location, revision: digest(bytes), record };
    } catch { throw new Error(reconcile); }
  }

  read(project: Project): ChoiceState {
    const { revision, record } = this.load(project);
    return visible(revision, record?.choice ?? null);
  }

  save(project: Project, expectedRevision: string, choice: WorkspaceChoice | null): ChoiceState {
    if (choice !== null && !validWorkspaceChoice(choice)) throw new Error(reconcile);
    const nextChoice = copyChoice(choice);
    const current = this.load(project);
    if (expectedRevision !== current.revision) throw new Error(changed);
    // A clear remains an explicit persisted record. Returning to an earlier
    // choice never restores its old revision; unchanged saved choices are no-ops.
    if (current.record && JSON.stringify(current.record.choice) === JSON.stringify(nextChoice)) return visible(current.revision, current.record.choice);
    if (current.record?.generation === Number.MAX_SAFE_INTEGER) throw new Error(reconcile);
    const next: ChoiceRecord = { version: 1, choiceId: current.record?.choiceId ?? randomUUID(), projectBinding: current.projectBinding,
      generation: (current.record?.generation ?? 0) + 1, choice: nextChoice };
    const bytes = JSON.stringify(next);
    if (Buffer.byteLength(bytes) > maxBytes) throw new Error(reconcile);
    try { writePrivate(this.directory, current.filename, bytes); }
    catch { throw new Error(reconcile); }
    return visible(digest(bytes), next.choice);
  }
}
