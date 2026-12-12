import { closeSync, fsyncSync, lstatSync, openSync, writeFileSync } from "node:fs";
import path from "node:path";
import { privatePath, readPrivate } from "../../../validation/private-files.js";
import { contentHash } from "../../../validation/windows-file-guard.js";
import { TASK_LIMITS } from "../../../validation/task-limits.js";
import { isObject } from "../../../validation/rpc.js";
import type { Project, TaskMode, VerificationSettings } from "../../shared/contracts.js";
import { validWorkspaceChoice, type WorkspaceChoice } from "../storage/workspace-choices.js";
import { workspaceTestCommand } from "../projects/workspaces.js";

export const TASK_CONFIG_FILE = "task-config.json";
type TaskConfigLimits = Readonly<{ [Key in keyof typeof TASK_LIMITS]: number }>;
type TaskConfigBase = Readonly<{
  projectId: string;
  projectRoot: string;
  mode: TaskMode;
  verification: Readonly<VerificationSettings>;
  limits: TaskConfigLimits;
}>;
export type TaskConfigSnapshot = TaskConfigBase & (
  Readonly<{ version: 1; workspaceChoice?: never; workspaceExecution?: never }> |
  Readonly<{ version: 2; workspaceChoice: Readonly<WorkspaceChoice>; workspaceExecution?: never }> |
  Readonly<{ version: 3; workspaceChoice: Readonly<WorkspaceChoice>; workspaceExecution: Readonly<{ selectionRevision: string; command: string }> }>
);
export type TaskConfigEvidence = Readonly<{ snapshot: TaskConfigSnapshot; bytes: string; sha256: string }>;
function invalid(): never { throw new Error("TASK_CONFIG_RECONCILE_REQUIRED"); }

export function hasTaskConfig(root: string): boolean {
  try {
    const stat = lstatSync(privatePath(root, TASK_CONFIG_FILE));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) invalid();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    invalid();
  }
}

// Capture before the task is accepted. These are data, not an additional grant
// of shell, path or file authority; existing D01 and mode checks remain in force.
export function captureTaskConfig(project: Project, mode: TaskMode, verification: VerificationSettings, workspaceChoice?: WorkspaceChoice,
  expectedSelectionRevision?: string, policy = TASK_LIMITS): TaskConfigSnapshot {
  if (!/^[a-f0-9-]{36}$/.test(project.id) || !path.isAbsolute(project.path) ||
    !["read", "write"].includes(mode) || !/^[a-f0-9]{64}$/.test(verification.revision) ||
    typeof verification.command !== "string" || verification.command.length > 2048 || verification.command.includes("\0")) invalid();
  const base = { projectId: project.id, projectRoot: path.resolve(project.path), mode,
    verification: Object.freeze({ revision: verification.revision, command: verification.command }), limits: Object.freeze({ ...policy }) };
  if (workspaceChoice === undefined) {
    if (expectedSelectionRevision !== undefined) invalid();
    return Object.freeze({ version: 1, ...base });
  }
  if (mode !== "write" || !validWorkspaceChoice(workspaceChoice)) invalid();
  const frozenChoice = Object.freeze({ ...workspaceChoice, scope: Object.freeze({ ...workspaceChoice.scope }) });
  if (expectedSelectionRevision === undefined) return Object.freeze({ version: 2, ...base, workspaceChoice: frozenChoice });
  if (typeof expectedSelectionRevision !== "string" || expectedSelectionRevision.length !== 64 || !/^[a-f0-9]{64}$/.test(expectedSelectionRevision)) invalid();
  return Object.freeze({ version: 3, ...base, workspaceChoice: frozenChoice, workspaceExecution: Object.freeze({
    selectionRevision: expectedSelectionRevision, command: workspaceTestCommand(workspaceChoice.scope.relative),
  }) });
}

export function taskVerificationCommand(config: TaskConfigSnapshot): string {
  return config.version === 3 ? config.workspaceExecution.command : config.verification.command;
}

// Exclusive, flushed creation preserves partial evidence after interruption.
// A continuation receives exactly the original bytes, without consulting the
// current project settings or creating another budget/limit context.
export function createTaskConfig(root: string, snapshot: TaskConfigSnapshot): TaskConfigEvidence {
  const file = privatePath(root, TASK_CONFIG_FILE);
  if (hasTaskConfig(root)) invalid();
  const bytes = JSON.stringify(snapshot) + "\n";
  const fd = openSync(file, "wx", 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  const evidence = Object.freeze({ snapshot, bytes, sha256: contentHash(bytes) });
  assertTaskConfig(root, evidence);
  return evidence;
}

export function assertTaskConfig(root: string, expected: TaskConfigEvidence): void {
  try {
    if (readPrivate(root, TASK_CONFIG_FILE, 128 * 1024) !== expected.bytes || contentHash(expected.bytes) !== expected.sha256) invalid();
  } catch { invalid(); }
}

// Absence remains valid only for historical records with no snapshot binding.
// A present new snapshot, missing digest or changed bytes is never repaired from
// today's project settings when reopening history or a review.
export function readOutcomeTaskConfig(root: string, outcome: Record<string, unknown>): TaskConfigEvidence | undefined {
  try {
    const digest = outcome.taskConfigSha256;
    if (digest === undefined && !hasTaskConfig(root)) return undefined;
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) invalid();
    const bytes = readPrivate(root, TASK_CONFIG_FILE, 128 * 1024);
    if (contentHash(bytes) !== digest) invalid();
    const value: unknown = JSON.parse(bytes);
    const exact = (object: Record<string, unknown>, fields: string[]) => Object.keys(object).length === fields.length && fields.every(field => Object.hasOwn(object, field));
    if (!isObject(value) || value.version !== 1 && value.version !== 2 && value.version !== 3 ||
      !exact(value, ["version", "projectId", "projectRoot", "mode", "verification", "limits", ...(value.version !== 1 ? ["workspaceChoice"] : []),
        ...(value.version === 3 ? ["workspaceExecution"] : [])]) ||
      typeof value.projectId !== "string" || typeof value.projectRoot !== "string" ||
      value.mode !== "read" && value.mode !== "write" || !isObject(value.verification) || !exact(value.verification, ["revision", "command"]) ||
      typeof value.verification.revision !== "string" || typeof value.verification.command !== "string" ||
      !isObject(value.limits) || !exact(value.limits, ["requests", "tools", "toolRounds", "consecutiveFailures", "durationMs", "commandMs"])) invalid();
    const limits = value.limits;
    if (Object.values(limits).some(limit => !Number.isSafeInteger(limit) || Number(limit) <= 0) || Number(limits.commandMs) > Number(limits.durationMs)) invalid();
    let choice: WorkspaceChoice | undefined;
    if (value.version !== 1) {
      if (!validWorkspaceChoice(value.workspaceChoice)) invalid();
      choice = value.workspaceChoice;
    }
    let selectionRevision: string | undefined;
    if (value.version === 3) {
      if (!isObject(value.workspaceExecution) || !exact(value.workspaceExecution, ["selectionRevision", "command"]) ||
        typeof value.workspaceExecution.selectionRevision !== "string" || typeof value.workspaceExecution.command !== "string") invalid();
      selectionRevision = value.workspaceExecution.selectionRevision;
    }
    const captured = captureTaskConfig({ id: value.projectId, path: value.projectRoot, name: "", files: [], excluded: 0 }, value.mode,
      { revision: value.verification.revision, command: value.verification.command }, choice, selectionRevision);
    if (value.version === 3 && (!isObject(value.workspaceExecution) || taskVerificationCommand(captured) !== value.workspaceExecution.command)) invalid();
    // Historical limits are evidence only; reading must not replace them with
    // today's constants or use them to authorize a new executable session.
    const snapshot: TaskConfigSnapshot = Object.freeze({ ...captured, limits: Object.freeze({
      requests: Number(limits.requests), tools: Number(limits.tools), toolRounds: Number(limits.toolRounds),
      consecutiveFailures: Number(limits.consecutiveFailures), durationMs: Number(limits.durationMs), commandMs: Number(limits.commandMs),
    }) });
    if (snapshot.projectRoot !== value.projectRoot) invalid();
    return Object.freeze({ snapshot, bytes, sha256: digest });
  } catch { invalid(); }
}

export function verifyTaskConfigRecord(root: string, task: Record<string, unknown>, outcome: Record<string, unknown>): TaskConfigEvidence | undefined {
  const evidence = readOutcomeTaskConfig(root, outcome);
  if (!evidence) { if (task.taskConfigSha256 !== undefined) invalid(); return undefined; }
  if (task.version !== 2 || task.taskConfigSha256 !== evidence.sha256 || task.projectId !== evidence.snapshot.projectId || task.mode !== evidence.snapshot.mode) invalid();
  return evidence;
}
