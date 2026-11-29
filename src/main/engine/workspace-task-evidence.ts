import path from "node:path";
import { readPrivate } from "../../../validation/private-files.js";
import { projectWriteLockId } from "../../../validation/project-write-lock.js";
import { isObject } from "../../../validation/rpc.js";
import { contentHash, type CapturedTree, type CapturedWriteScope } from "../../../validation/windows-file-guard.js";
import { parseProjectWorkspaces } from "../projects/workspaces.js";
import { assertTaskConfig, type TaskConfigEvidence } from "./task-config.js";

type WorkspaceBaseline = CapturedTree & { version: 3; taskId: string; projectId: string; rootIdentity: string; writeScope: CapturedWriteScope };
export type WorkspaceTaskBaselineEvidence = Readonly<{ baseline: WorkspaceBaseline; rootIdentity: string;
  scope: CapturedWriteScope; relative: string; sha256: string }>;
const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const same = (left: string, right: string) => path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
const exact = (value: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
function invalid(): never { throw new Error("TASK_CONFIG_RECONCILE_REQUIRED"); }

// A pre-launch source refusal is allowed to retain the newly captured entity
// alongside the older chosen entity. Such a record proves no executable scope.
export function recordedUnstartedFailure(outcome: Record<string, unknown>): boolean {
  return outcome.status === "failed" && outcome.started === false && outcome.requests === 0 && outcome.cleanExit === true &&
    outcome.threadId === null && outcome.turnId === null;
}

// Read only coordinator-owned evidence. This does not inspect the current
// project, authorize replay, consume a suspended review or replace the native
// entity check at application time. Legacy generic failures need not call it.
export function assertWorkspaceTaskBaseline(chatRoot: string, task: Record<string, unknown>, evidence: TaskConfigEvidence | undefined): WorkspaceTaskBaselineEvidence | undefined {
  try {
    const chatId = path.basename(chatRoot), appRoot = path.dirname(path.dirname(chatRoot));
    if (!uuid(chatId) || !same(chatRoot, path.join(appRoot, "tasks", chatId)) || task.chatId !== chatId ||
      typeof task.runRoot !== "string" || !path.isAbsolute(task.runRoot) || typeof task.taskDirectory !== "string" || !path.isAbsolute(task.taskDirectory)) invalid();
    const taskId = path.basename(task.taskDirectory);
    if (!uuid(taskId) || !same(task.taskDirectory, path.join(appRoot, "reviews", taskId))) invalid();
    const snapshot = evidence?.snapshot;
    if (evidence) {
      if (task.version !== 2 || task.taskConfigSha256 !== evidence.sha256 || task.projectId !== snapshot!.projectId || task.mode !== snapshot!.mode ||
        !uuid(path.basename(task.runRoot)) || !same(path.dirname(task.runRoot), path.join(chatRoot, "turns"))) invalid();
      assertTaskConfig(task.runRoot, evidence);
    } else if (task.taskConfigSha256 !== undefined) invalid();
    const relative = `reviews/${taskId}/private/baseline.json`;
    const bytes = readPrivate(appRoot, relative, 24 * 1024 * 1024), baseline: unknown = JSON.parse(bytes);
    if (!isObject(baseline) || baseline.taskId !== taskId) invalid();
    const scoped = baseline.version === 3 || Object.hasOwn(baseline, "writeScope");
    if (!scoped && snapshot?.version !== 3) return undefined;
    if (snapshot?.version !== 3 || snapshot.mode !== "write" ||
      !exact(baseline, ["version", "taskId", "projectId", "rootIdentity", "writeScope", "files", "excluded"]) || baseline.version !== 3) invalid();
    if (readPrivate(task.runRoot, "task.json", 8192) !== JSON.stringify(task)) invalid();
    const choice = snapshot.workspaceChoice, scope = baseline.writeScope;
    const projectHash = projectWriteLockId(snapshot.projectRoot);
    if (baseline.projectId !== projectHash || baseline.rootIdentity !== choice.rootIdentity || !isObject(scope) ||
      !exact(scope, ["relative", "identity"]) || scope.relative !== choice.scope.relative || scope.identity !== choice.scope.identity) invalid();
    const report = parseProjectWorkspaces(baseline as unknown as CapturedTree);
    if (report.status !== "available" || report.sourceRevision !== choice.sourceRevision ||
      !report.packages.some(item => item.relative === choice.scope.relative && item.name === choice.name)) invalid();
    return { baseline: baseline as unknown as WorkspaceBaseline, rootIdentity: choice.rootIdentity,
      scope: Object.freeze({ relative: choice.scope.relative, identity: choice.scope.identity }), relative, sha256: contentHash(bytes) };
  } catch { invalid(); }
}
