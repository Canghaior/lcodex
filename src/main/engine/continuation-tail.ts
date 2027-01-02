import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { privatePath, readPrivate, writePrivate } from "../../../validation/private-files.js";
import { isObject } from "../../../validation/rpc.js";
import { readOwnedEngineExit } from "../../../validation/owned-engine.js";
import { TASK_LIMITS } from "../../../validation/task-limits.js";
import { historicalPro, isProvider, providerProfile } from "../../shared/providers.js";
import { hasTaskConfig, readOutcomeTaskConfig, TASK_CONFIG_FILE, verifyTaskConfigRecord } from "./task-config.js";
import { assertWorkspaceTaskBaseline, recordedUnstartedFailure } from "./workspace-task-evidence.js";

export type ContinuationTail = { outcome: Record<string, unknown>; identity: Record<string, unknown>;
  attemptRoot?: string; promoted: boolean; evidence: [string, string][] };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ownerName = /^owner-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const absentHash = digest("lcodex-continuation-file-absent-v1");
const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
function requireTail(value: unknown): asserts value { if (!value) throw new Error("TASK_CONTINUATION_RECONCILE_REQUIRED"); }
const id = (value: unknown): value is string => typeof value === "string" && uuid.test(value);
const integer = (value: unknown, minimum: number, maximum: number): value is number =>
  Number.isSafeInteger(value) && Number(value) >= minimum && Number(value) <= maximum;
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const confirmed = (outcome: Record<string, unknown>) => outcome.cleanExit === true || outcome.processesEnded === true && outcome.reconciledExit === true;

function checkedRoot(root: string): string {
  requireTail(path.isAbsolute(root));
  const resolved = path.resolve(root);
  privatePath(resolved, ".continuation-path-check");
  requireTail(same(realpathSync.native(resolved), resolved));
  return resolved;
}

// Read one bounded, non-linked file through its retained handle and ensure the
// protected pathname still identifies that same file after the read.
function readRecord(root: string, relative: string, evidence: [string, string][], optional = false): Record<string, unknown> | undefined {
  const file = privatePath(root, relative);
  try { lstatSync(file); }
  catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") { evidence.push([relative, absentHash]); return undefined; }
    throw error;
  }
  const fd = openSync(file, "r");
  try {
    const before = fstatSync(fd, { bigint: true });
    requireTail(before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= 8192n);
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, length);
      if (!count) break; length += count;
    }
    requireTail(length === Number(before.size));
    const bytes = buffer.subarray(0, length), after = fstatSync(fd, { bigint: true });
    const current = lstatSync(privatePath(root, relative), { bigint: true });
    requireTail(!current.isSymbolicLink() && current.nlink === 1n &&
      [after, current].every(value => value.dev === before.dev && value.ino === before.ino && value.birthtimeNs === before.birthtimeNs &&
        value.size === before.size && value.mtimeNs === before.mtimeNs && value.ctimeNs === before.ctimeNs));
    const value: unknown = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
    requireTail(isObject(value)); evidence.push([relative, digest(bytes)]); return value;
  } finally { closeSync(fd); }
}

function certifyOwner(root: string, prefix: string, evidence: [string, string][]) {
  const pointer = readRecord(root, `${prefix}continuation-owner.json`, evidence);
  requireTail(pointer && exact(pointer, ["version", "control"]) && pointer.version === 1 &&
    typeof pointer.control === "string" && ownerName.test(pointer.control));
  const control = path.join(root, prefix, pointer.control);
  checkedRoot(control);
  const certificate = readRecord(root, `${prefix}${pointer.control}/result.json`, evidence);
  const exited = readOwnedEngineExit(control);
  requireTail(certificate && exited?.processesEnded === true && certificate.processesEnded === true &&
    certificate.forced === exited.forced && certificate.engineExitCode === exited.engineExitCode &&
    certificate.helperDrainAttempted === exited.helperDrainAttempted);
}

export function assertRegisteredTaskOwnerEnded(root: string): void {
  certifyOwner(checkedRoot(root), "", []);
}

// Called after the native owner request is written, immediately before spawn.
// A later owner may replace this pointer only after the previous exact Job ended.
export function registerContinuationOwner(root: string, controlDirectory: string): void {
  try {
    root = checkedRoot(root);
    const control = checkedRoot(controlDirectory), name = path.basename(control);
    requireTail(same(path.dirname(control), root) && ownerName.test(name));
    const request = lstatSync(privatePath(control, "request.json"));
    requireTail(request.isFile() && request.nlink === 1);
    const evidence: [string, string][] = [];
    const previous = readRecord(root, "continuation-owner.json", evidence, true);
    if (previous) {
      requireTail(previous.control !== name); certifyOwner(root, "", []);
    }
    writePrivate(root, "continuation-owner.json", JSON.stringify({ version: 1, control: name }));
  } catch { throw new Error("TASK_CONTINUATION_RECONCILE_REQUIRED"); }
}

function promotionRecord(attempt: string, evidence: [string, string][]) {
  const hashes = new Map(evidence), prefix = `continuations/${attempt}/`;
  return { version: 1, attempt, sourceOutcomeSha256: hashes.get("outcome.json"), sourceIdentitySha256: hashes.get("identity.json"),
    checkpointSha256: hashes.get("paused-checkpoint.json"), intentSha256: hashes.get("continuation-intent.json"),
    outcomeSha256: hashes.get(`${prefix}outcome.json`), identitySha256: hashes.get(`${prefix}identity.json`) };
}

export function readContinuationTail(runRoot: string, sourceOutcome: Record<string, unknown>, sourceIdentity: Record<string, unknown>): ContinuationTail | null {
  if (sourceOutcome.status !== "paused") return null;
  try {
    const root = checkedRoot(runRoot), evidence: [string, string][] = [];
    const policy = readOutcomeTaskConfig(root, sourceOutcome)?.snapshot.limits ?? TASK_LIMITS;
    requireTail(id(path.basename(root)) && id(sourceIdentity.threadId) && id(sourceIdentity.turnId) &&
      sourceOutcome.threadId === sourceIdentity.threadId && sourceOutcome.turnId === sourceIdentity.turnId &&
      isProvider(sourceOutcome.provider) && (sourceOutcome.model === providerProfile(sourceOutcome.provider).id || historicalPro(sourceOutcome.provider,sourceOutcome.model)) && confirmed(sourceOutcome) &&
      integer(sourceOutcome.requests, 1, policy.requests - 1));
    const originalOutcome = readRecord(root, "outcome.json", evidence), originalIdentity = readRecord(root, "identity.json", evidence);
    requireTail(isDeepStrictEqual(originalOutcome, sourceOutcome) && isDeepStrictEqual(originalIdentity, sourceIdentity) &&
      exact(sourceIdentity, ["threadId", "turnId"]));
    const sourceConfig = readOutcomeTaskConfig(root, sourceOutcome);
    if (sourceConfig) evidence.push([TASK_CONFIG_FILE, sourceConfig.sha256]);
    const checkpoint = readRecord(root, "paused-checkpoint.json", evidence);
    requireTail(checkpoint && exact(checkpoint, ["version", "threadId", "turnId", "trialId", "deadline", "workspace", "historyHome", "requests", "tools", "rolloutRelativePath", "rolloutSha256"]) &&
      checkpoint.version === 1 && checkpoint.threadId === sourceIdentity.threadId && checkpoint.turnId === sourceIdentity.turnId &&
      typeof checkpoint.trialId === "string" && checkpoint.trialId.startsWith("desktop-") && id(checkpoint.trialId.slice(8)) &&
      integer(checkpoint.deadline, 1, Number.MAX_SAFE_INTEGER) && checkpoint.requests === sourceOutcome.requests &&
      integer(checkpoint.tools, 1, policy.tools) && typeof checkpoint.workspace === "string" && path.isAbsolute(checkpoint.workspace) &&
      typeof checkpoint.historyHome === "string" && path.isAbsolute(checkpoint.historyHome) &&
      typeof checkpoint.rolloutRelativePath === "string" && checkpoint.rolloutRelativePath.startsWith("sessions/") &&
      !checkpoint.rolloutRelativePath.includes("\\") && !checkpoint.rolloutRelativePath.split("/").some(part => ["", ".", ".."].includes(part)) &&
      typeof checkpoint.rolloutSha256 === "string" && /^[a-f0-9]{64}$/.test(checkpoint.rolloutSha256));
    certifyOwner(root, "", evidence);
    const intent = readRecord(root, "continuation-intent.json", evidence, true);
    const result = readRecord(root, "continuation-result.json", evidence, true);
    if (!intent) {
      requireTail(!result);
      return { outcome: originalOutcome!, identity: originalIdentity!, promoted: false, evidence };
    }
    requireTail(exact(intent, ["version", "attempt", "trialId", "threadId", "turnId"]) && (intent.version === 1 || intent.version === 2 && !!sourceConfig) && id(intent.attempt) &&
      intent.trialId === checkpoint.trialId && intent.threadId === sourceIdentity.threadId && intent.turnId === sourceIdentity.turnId);
    const prefix = `continuations/${intent.attempt}/`, attemptRoot = checkedRoot(path.join(root, "continuations", intent.attempt));
    requireTail(same(path.dirname(attemptRoot), path.join(root, "continuations")));
    certifyOwner(root, prefix, evidence);
    const identity = readRecord(root, `${prefix}identity.json`, evidence), outcome = readRecord(root, `${prefix}outcome.json`, evidence);
    requireTail(identity && exact(identity, ["threadId", "turnId"]) && identity.threadId === sourceIdentity.threadId &&
      id(identity.turnId) && identity.turnId !== sourceIdentity.turnId && outcome && outcome.threadId === identity.threadId && outcome.turnId === identity.turnId &&
      outcome.provider === sourceOutcome.provider && outcome.model === sourceOutcome.model &&
      ["completed", "stopped", "failed", "reconcile"].includes(String(outcome.status)) &&
      integer(outcome.requests, Number(sourceOutcome.requests), intent.version === 2 ? policy.requests : Number(sourceOutcome.requests) + 1) &&
      typeof outcome.cleanExit === "boolean" && typeof outcome.processesEnded === "boolean" && typeof outcome.reconciledExit === "boolean" &&
      (outcome.status !== "completed" || Number(outcome.requests) > Number(sourceOutcome.requests)));
    const continuationConfig = readOutcomeTaskConfig(attemptRoot, outcome);
    requireTail(sourceConfig?.bytes === continuationConfig?.bytes);
    if (continuationConfig) evidence.push([`${prefix}${TASK_CONFIG_FILE}`, continuationConfig.sha256]);
    if (result) requireTail(outcome.status === "completed" && confirmed(outcome) && isDeepStrictEqual(result, promotionRecord(intent.attempt, evidence)));
    return { outcome, identity, attemptRoot, promoted: !!result, evidence };
  } catch { throw new Error("TASK_CONTINUATION_RECONCILE_REQUIRED"); }
}

export function readCurrentTaskOutcome(chatRoot: string, raw = readPrivate(chatRoot, "outcome.json", 8192)): Record<string, unknown> {
  const outcome: unknown = JSON.parse(raw);
  if (!isObject(outcome)) throw new Error("ENGINE_HISTORY_MISMATCH");
  let task: unknown;
  if (existsSync(privatePath(chatRoot, "task.json"))) task = JSON.parse(readPrivate(chatRoot, "task.json", 8192));
  const boundRoot = isObject(task) && typeof task.runRoot === "string" && same(path.dirname(task.runRoot), path.join(chatRoot, "turns")) && id(path.basename(task.runRoot));
  if (outcome.taskConfigSha256 !== undefined || isObject(task) && task.taskConfigSha256 !== undefined ||
    boundRoot && isObject(task) && hasTaskConfig(String(task.runRoot))) {
    if (!boundRoot || !isObject(task) || typeof task.runRoot !== "string" || readPrivate(task.runRoot, "outcome.json", 8192) !== raw) throw new Error("TASK_CONFIG_RECONCILE_REQUIRED");
    const evidence = verifyTaskConfigRecord(task.runRoot, task, outcome);
    // Generic v2 selection failures remain readable. The executable workspace
    // workflow additionally binds its captured entity before history is reused.
    if (evidence?.snapshot.version === 3 && !recordedUnstartedFailure(outcome)) {
      assertWorkspaceTaskBaseline(chatRoot, task, evidence);
    }
  }
  if (outcome.status === "reconcile" && outcome.code === "RPC_FRAME_TOO_LARGE" && outcome.processesEnded === true &&
      outcome.cleanExit === true && boundRoot && isObject(task) && typeof task.runRoot === "string" &&
      existsSync(privatePath(task.runRoot, "recovered-review.json"))) {
    const proof = JSON.parse(readPrivate(task.runRoot,"recovered-review.json"));
    if (proof.outcome !== digest(raw) || proof.task !== digest(readPrivate(chatRoot,"task.json")) ||
        typeof task.taskDirectory !== "string" || typeof proof.id !== "string" ||
        JSON.parse(readPrivate(task.taskDirectory,"private/review.json",24*1024*1024)).id !== proof.id)
      throw new Error("REVIEW_CONTENT_CHANGED");
    return { ...outcome, status:"completed", code:null };
  }
  if (outcome.status !== "paused") return outcome;
  requireTail(isObject(task) && typeof task.runRoot === "string" && same(path.dirname(task.runRoot), path.join(chatRoot, "turns")) &&
    readPrivate(task.runRoot, "outcome.json", 8192) === raw);
  const rawIdentity = readPrivate(task.runRoot, "identity.json", 8192);
  const identity: unknown = JSON.parse(rawIdentity);
  requireTail(isObject(identity) && readPrivate(chatRoot, "identity.json", 8192) === rawIdentity);
  const tail = readContinuationTail(task.runRoot, outcome, identity);
  requireTail(tail?.promoted); return tail.outcome;
}

// Only the coordinator's post-seal path calls promotion. This is one immutable
// commit record; source outcome, identity and checkpoint are never replaced.
export function promoteContinuationTail(runRoot: string, sourceOutcome: Record<string, unknown>, sourceIdentity: Record<string, unknown>): ContinuationTail {
  try {
    const tail = readContinuationTail(runRoot, sourceOutcome, sourceIdentity);
    requireTail(tail?.attemptRoot && tail.outcome.status === "completed" && confirmed(tail.outcome));
    if (tail.promoted) return tail;
    const rechecked = readContinuationTail(runRoot, sourceOutcome, sourceIdentity);
    requireTail(rechecked && isDeepStrictEqual(rechecked.evidence, tail.evidence));
    const result = promotionRecord(path.basename(tail.attemptRoot), tail.evidence);
    const file = privatePath(runRoot, "continuation-result.json"), fd = openSync(file, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify(result) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
    const promoted = readContinuationTail(runRoot, sourceOutcome, sourceIdentity);
    requireTail(promoted?.promoted); return promoted;
  } catch { throw new Error("TASK_CONTINUATION_RECONCILE_REQUIRED"); }
}
