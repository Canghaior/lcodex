import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { privatePath, readPrivate, writePrivate } from "../../../validation/private-files.js";
import { contentHash, type WindowsFileGuard } from "../../../validation/windows-file-guard.js";
import { abandonStoppedIsolatedWorkspace } from "../../../validation/abandon-isolated.js";
import { inspectApplyJournal } from "../../../validation/apply-journal.js";
import { isObject } from "../../../validation/rpc.js";
import type { Chat, Project } from "../../shared/contracts.js";
import { historicalPro, providerProfile } from "../../shared/providers.js";
import { validRecoveryReport, type RecoveryCode, type RecoveryReport } from "../../shared/recovery.js";
import { readContinuationTail, type ContinuationTail } from "./continuation-tail.js";
import { TASK_CONFIG_FILE, verifyTaskConfigRecord, type TaskConfigEvidence } from "./task-config.js";
import { assertWorkspaceTaskBaseline, recordedUnstartedFailure } from "./workspace-task-evidence.js";

const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "") || error instanceof Error && error.message === "STORAGE_PATH_MISSING";
type HistoryTarget = { root: string; home: string; threadId: string; turnId: string | null; allowInterrupted: boolean };
type Inspection = { report: RecoveryReport; target?: HistoryTarget; unstarted?: { root: string; taskDirectory: string } };
const unstartedOutcome = (provider: RecoveryReport["provider"], model: string) => JSON.stringify({ provider, model, status: "stopped", code: "TASK_ISOLATED_ABANDONED", threadId: null, turnId: null,
  cleanExit: true, processesEnded: true, reconciledExit: false, requests: 0, started: false, recovery: "verified-before-launch" });

// No credentials, process termination, model API, project contents, or mutation of
// task evidence is available here. A saved PID is never treated as process identity.
export function inspectTaskRecovery(root: string, chat: Chat, project: Project): Inspection {
  if (!uuid(chat.id) || !uuid(project.id) || chat.projectId !== project.id) throw new Error("RECOVERY_IDENTITY_INVALID");
  const current=providerProfile(chat.provider);
  const profile=historicalPro(chat.provider,chat.model)?{...current,id:chat.model!}:current;
  const sources: [string, string | null][] = [];
  const report: RecoveryReport = { version: 1, id: randomUUID(), chatId: chat.id, projectId: project.id, provider: profile.provider, model: profile.id,
    checkedAt: new Date().toISOString(), evidenceHash: "", records: "verified", processes: "unknown", activity: "not-recorded", history: "not-checked",
    files: "unknown", lock: "unknown", nextAction: "keep-records", codes: [] };
  const code = (value: RecoveryCode) => { if (!report.codes.includes(value)) report.codes.push(value); };
  const finish = (target?: HistoryTarget, unstarted?: Inspection["unstarted"]): Inspection => {
    report.evidenceHash = contentHash(JSON.stringify(sources));
    return { report, ...(target ? { target } : {}), ...(unstarted ? { unstarted } : {}) };
  };
  const read = (relative: string, limit?: number): string | undefined => {
    try { const value = readPrivate(root, relative, limit); sources.push([relative, contentHash(value)]); return value; }
    catch (error) { if (missing(error)) { sources.push([relative, null]); return undefined; } throw error; }
  };
  const json = (relative: string, limit?: number): Record<string, unknown> | undefined => {
    const text = read(relative, limit); if (text === undefined) return undefined;
    const value: unknown = JSON.parse(text); if (!isObject(value)) throw new Error("RECOVERY_RECORD_INVALID"); return value;
  };
  const chatRoot = path.join(root, "tasks", chat.id), chatRelative = `tasks/${chat.id}`;
  let task: Record<string, unknown> | undefined, attempt: Record<string, unknown> | undefined;
  try { task = json(`${chatRelative}/task.json`); attempt = json(`${chatRelative}/attempt.json`); }
  catch { report.records = "inconsistent"; code("TASK_RECORD_INVALID"); return finish(); }
  if (!task) { report.records = "missing"; code("TASK_RECORD_MISSING"); code("PROCESS_END_UNPROVEN"); return finish(); }
  if (task.version !== undefined && task.version !== 1 && task.version !== 2) { report.records = "inconsistent"; code("TASK_RECORD_INVALID"); return finish(); }
  if (task.chatId !== chat.id || task.projectId !== project.id || task.mode !== chat.mode ||
    attempt && (attempt.version !== 1 || attempt.chatId !== chat.id || attempt.projectId !== project.id || attempt.runRoot !== task.runRoot)) {
    report.records = "inconsistent"; code("TASK_IDENTITY_MISMATCH"); return finish();
  }
  const matchesModel = (value: Record<string, unknown>) => (value.provider ?? "deepseek") === profile.provider && (value.model ?? providerProfile("deepseek").id) === profile.id;
  if (!matchesModel(task) || chat.model !== undefined && chat.model !== profile.id) { report.records = "inconsistent"; code("TASK_MODEL_MISMATCH"); return finish(); }
  let runRoot: string, taskDirectory: string, projectHash: string, baseline: Record<string, unknown>, baselineBytes: string;
  try {
    if (typeof task.runRoot !== "string" || typeof task.taskDirectory !== "string" || !path.isAbsolute(task.runRoot) || !path.isAbsolute(task.taskDirectory)) throw new Error();
    runRoot = path.resolve(task.runRoot); taskDirectory = path.resolve(task.taskDirectory);
    const taskId = path.basename(taskDirectory);
    if (!uuid(taskId) || !same(taskDirectory, path.join(root, "reviews", taskId)) ||
      !(same(runRoot, chatRoot) || uuid(path.basename(runRoot)) && same(path.dirname(runRoot), path.join(chatRoot, "turns")))) throw new Error();
    for (const directory of [root, chatRoot, runRoot, taskDirectory]) {
      privatePath(directory, ".recovery-path-check");
      if (!same(realpathSync.native(directory), directory)) throw new Error();
    }
    const canonical = realpathSync(project.path); projectHash = contentHash(process.platform === "win32" ? canonical.toLowerCase() : canonical);
    const runRelative = path.relative(root, runRoot);
    if (!same(runRoot, chatRoot)) {
      const mirror = json(`${runRelative}/task.json`);
      if (!mirror || contentHash(JSON.stringify(mirror)) !== contentHash(JSON.stringify(task))) throw new Error();
    }
    const captured = read(`reviews/${taskId}/private/baseline.json`, 24 * 1024 * 1024);
    if (captured === undefined) {
      report.records = "missing"; code("TASK_RECORD_MISSING"); code("PROCESS_END_UNPROVEN"); return finish();
    }
    baselineBytes = captured;
    const parsed: unknown = JSON.parse(captured);
    if (!isObject(parsed) || parsed.taskId !== taskId || parsed.projectId !== projectHash) throw new Error();
    baseline = parsed;
  } catch { report.records = "inconsistent"; code("TASK_PATH_REFUSED"); return finish(); }

  const reviewRelative = path.relative(root, taskDirectory), runRelative = path.relative(root, runRoot);
  let configEvidence: TaskConfigEvidence | undefined;
  try {
    const bytes = read(`${runRelative}/${TASK_CONFIG_FILE}`, 128 * 1024);
    // Preparation can stop before outcome.json exists. Bind the snapshot to
    // task.json now; a real outcome must repeat the same digest below.
    configEvidence = verifyTaskConfigRecord(runRoot, task, { taskConfigSha256: task.taskConfigSha256 });
    if (configEvidence?.bytes !== bytes) throw new Error();
  } catch { report.records = "inconsistent"; code("TASK_RECORD_INVALID"); return finish(); }
  let applicationSafe = false, suspendedReview = false;
  try {
    const journal = read(`${reviewRelative}/private/apply.jsonl`);
    if (journal === undefined) throw new Error();
    const pending = inspectApplyJournal(journal, new Map());
    const entries = journal.trimEnd().split("\n").map(line => JSON.parse(line));
    if (entries[0].taskId !== path.basename(taskDirectory) || entries[0].projectId !== projectHash) throw new Error();
    const applied = entries.some(entry => entry.type === "intent" || entry.type === "result");
    if (applied || pending.length || chat.changes.some(change => change.status === "needs-reconcile")) {
      report.files = "application-recorded"; code("ORIGINAL_APPLICATION_RECORDED");
    } else if (chat.reviewId || chat.changes.some(change => change.status === "pending") || entries.some(entry => entry.type === "sealed") && entries.at(-1).type !== "closed") {
      report.files = "review-pending"; code("REVIEW_REOPEN_REQUIRED");
    } else { report.files = entries.at(-1).type === "closed" ? "closed" : "never-applied"; applicationSafe = true; }
    if (report.files === "review-pending" && chat.reviewId) {
      const suspension = json(`${reviewRelative}/private/suspended.json`);
      if (suspension) {
        if (suspension.version !== 1 || suspension.reviewId !== chat.reviewId || !isObject(suspension.hashes)) throw new Error();
        for (const name of ["baseline.json", "frozen.json", "review.json", "apply.jsonl"]) {
          const text = read(`${reviewRelative}/private/${name}`, name.endsWith("jsonl") ? 1024 * 1024 : 24 * 1024 * 1024);
          if (text === undefined || contentHash(text) !== suspension.hashes[name]) throw new Error();
        }
        suspendedReview = true;
      }
    }
  } catch { report.records = "inconsistent"; code("APPLY_RECORD_INVALID"); }
  try {
    const lock = json(`reviews/${projectHash}.lock`);
    if (!lock) report.lock = "absent";
    else {
      report.lock = "held";
      if (lock.version !== 1 || lock.projectId !== projectHash || lock.ownerTaskId !== path.basename(taskDirectory) || !Number.isSafeInteger(lock.pid) || Number(lock.pid) <= 0) throw new Error();
      // A live/reused PID keeps the lock. ESRCH proves only this coordinator PID
      // is absent now; it says nothing about a legacy engine or its descendants.
      if (lock.pid === process.pid) report.activity = "current-coordinator";
      else try { process.kill(Number(lock.pid), 0); report.activity = "pid-present-unverified"; }
      catch (error) { report.activity = (error as NodeJS.ErrnoException).code === "ESRCH" ? "pid-absent" : "unknown"; }
      if (report.activity !== "pid-absent") code("LOCK_OWNER_UNVERIFIED");
    }
  } catch { report.lock = "unknown"; report.activity = "unknown"; report.records = "inconsistent"; code("LOCK_OWNER_UNVERIFIED"); }

  let outcome: Record<string, unknown> | undefined, identity: Record<string, unknown> | undefined;
  try {
    outcome = json(`${runRelative}/outcome.json`);
    const latest = same(runRoot, chatRoot) ? outcome : json(`${chatRelative}/outcome.json`);
    // A run-only explicit pre-launch disposition is the one resumable write
    // window. A latest-only record can belong to an earlier turn and is never
    // evidence for this attempt, including when its mirror is missing.
    const recoveryWriteWindow = outcome && !latest && JSON.stringify(outcome) === unstartedOutcome(profile.provider, profile.id);
    if (Boolean(outcome) !== Boolean(latest) && !recoveryWriteWindow || outcome && latest && JSON.stringify(outcome) !== JSON.stringify(latest)) throw new Error();
    if (outcome && !matchesModel(outcome)) { code("TASK_MODEL_MISMATCH"); throw new Error(); }
    identity = json(`${runRelative}/identity.json`);
    const latestIdentity = same(runRoot, chatRoot) ? identity : json(`${chatRelative}/identity.json`);
    if (Boolean(identity) !== Boolean(latestIdentity) || identity && latestIdentity && (identity.threadId !== latestIdentity.threadId || identity.turnId !== latestIdentity.turnId)) throw new Error();
  } catch { report.records = "inconsistent"; code("OUTCOME_INVALID"); return finish(); }
  const recoveredBeforeLaunch = outcome && JSON.stringify(outcome) === unstartedOutcome(profile.provider, profile.id);
  try {
    if (outcome && !recoveredBeforeLaunch) {
      const bound = verifyTaskConfigRecord(runRoot, task, outcome);
      if (bound?.bytes !== configEvidence?.bytes) throw new Error();
      // A rejected selection can retain a baseline from the replacement
      // entity. It is inspectable as a zero-request failure, never reopenable.
      const needsScopeBinding = baseline.version === 3 || Object.hasOwn(baseline, "writeScope") || configEvidence?.snapshot.version === 3;
      if (needsScopeBinding && (!recordedUnstartedFailure(outcome) || !applicationSafe || chat.reviewId || chat.changes.length)) {
        const scoped = assertWorkspaceTaskBaseline(chatRoot, task, configEvidence);
        if (!scoped || scoped.sha256 !== contentHash(baselineBytes)) throw new Error();
      }
    }
  } catch { report.records = "inconsistent"; code("TASK_RECORD_INVALID"); return finish(); }
  if (!outcome || recoveredBeforeLaunch) {
    // v2's attempt pointer is written before preparation, and launch intent is
    // durably written before executeSession can create an engine or request.
    // Absence is meaningful only with this complete new-format proof. Legacy
    // records, truncated intent, and an owner directory never take this route.
    try {
      const intent = read(`${runRelative}/launch-intent.json`);
      const ownerNames = readdirSync(runRoot).filter(name => name.startsWith("owner-")).sort();
      sources.push([`${runRelative}/owner-directory-names`, contentHash(JSON.stringify(ownerNames))]);
      if (task.version === 2 && task.state === "prepared" && attempt?.phase === "preparing" && intent === undefined && !identity && !ownerNames.length &&
        report.records === "verified" && applicationSafe && !chat.reviewId && !chat.changes.length) {
        report.processes = "proven-not-started"; report.history = "not-started"; code("NOT_STARTED_PROVEN");
        if (chat.execution === "reconcile" && (report.activity === "pid-absent" || report.lock === "absent")) report.nextAction = "abandon-isolated";
        return finish(undefined, { root: runRoot, taskDirectory });
      }
    } catch { report.records = "inconsistent"; code("TASK_RECORD_INVALID"); }
    if (recoveredBeforeLaunch) { report.records = "inconsistent"; code("OUTCOME_INVALID"); }
    else { report.records = report.records === "inconsistent" ? "inconsistent" : "missing"; code("OUTCOME_MISSING"); }
    code("PROCESS_END_UNPROVEN"); if (!identity) code("IDENTITY_MISSING"); return finish();
  }
  let continuation: ContinuationTail | null = null, historyRoot = runRoot;
  if (outcome.status === "paused") {
    try {
      if (!identity) throw new Error();
      continuation = readContinuationTail(runRoot, outcome, identity);
      if (!continuation) throw new Error();
      for (const [relative, hash] of continuation.evidence) sources.push([`${runRelative}/${relative}`, hash]);
      outcome = continuation.outcome; identity = continuation.identity;
      historyRoot = continuation.attemptRoot ?? runRoot;
    } catch { report.records = "inconsistent"; code("OUTCOME_INVALID"); code("PROCESS_END_UNPROVEN"); return finish(); }
  }
  if (!["completed", "stopped", "failed", "reconcile", ...(continuation ? ["paused"] : [])].includes(String(outcome.status)) || !Number.isSafeInteger(outcome.requests) || Number(outcome.requests) < 0 || Number(outcome.requests) > (configEvidence?.snapshot.limits.requests ?? 8)) {
    report.records = "inconsistent"; code("OUTCOME_INVALID"); return finish();
  }
  if (outcome.started === false && outcome.requests === 0 && outcome.cleanExit === true && outcome.threadId === null && outcome.turnId === null && !identity && outcome.status === "failed") {
    report.processes = "recorded-not-started"; code("NOT_STARTED_RECORDED"); return finish();
  }
  if (continuation || outcome.cleanExit === true || outcome.processesEnded === true) report.processes = "recorded-ended";
  else code("PROCESS_END_UNPROVEN");
  if (!identity && uuid(outcome.threadId) && outcome.turnId === null && outcome.requests === 0 && report.records === "verified" && report.processes === "recorded-ended" &&
    !["pid-present-unverified", "unknown"].includes(report.activity) && (task.previousTurnId === null || uuid(task.previousTurnId))) {
    if (!same(runRoot, chatRoot) && applicationSafe && !chat.reviewId && !chat.changes.length && chat.execution === "reconcile" && report.lock === "held" && report.activity === "pid-absent") report.nextAction = "abandon-isolated";
    return finish({ root: runRoot, home: path.join(chatRoot, "home"), threadId: outcome.threadId, turnId: task.previousTurnId as string | null, allowInterrupted: true });
  }
  if (!identity) { code("IDENTITY_MISSING"); return finish(); }
  if (!uuid(identity.threadId) || !uuid(identity.turnId) || identity.threadId !== outcome.threadId || identity.turnId !== outcome.turnId) {
    report.records = "inconsistent"; code("IDENTITY_MISMATCH"); return finish();
  }
  if (report.records !== "verified" || report.processes !== "recorded-ended" || ["pid-present-unverified", "unknown"].includes(report.activity)) return finish();
  // This is a recommendation, never an authorization token. Existing reopen /
  // abandonment handlers must repeat all their checks when explicitly invoked.
  const currentLayout = !same(runRoot, chatRoot), confirmedExit = outcome.cleanExit === true || outcome.processesEnded === true && outcome.reconciledExit === true;
  const completedAuthority = !continuation || continuation.promoted;
  if (chat.execution === "reconcile" && currentLayout && report.files === "review-pending" && chat.reviewId && outcome.status === "completed" && completedAuthority && confirmedExit && suspendedReview && report.lock === "absent") report.nextAction = "reopen-review";
  else if (currentLayout && applicationSafe && !chat.reviewId && !chat.changes.length && chat.execution === "reconcile" && report.lock === "held" && report.activity === "pid-absent") report.nextAction = "abandon-isolated";
  return finish({ root: historyRoot, home: path.join(chatRoot, "home"), threadId: identity.threadId, turnId: identity.turnId, allowInterrupted: outcome.status !== "completed" || !completedAuthority });
}

export async function reconcileTaskRecords(root: string, chat: Chat, project: Project, readHistory: (target: HistoryTarget) => Promise<string>): Promise<RecoveryReport> {
  const { report, target } = inspectTaskRecovery(root, chat, project);
  if (target) {
    try {
      const terminal = await readHistory(target);
      if (!["completed", "failed", "interrupted", "not-started"].includes(terminal) || !target.allowInterrupted && terminal !== "completed") throw new Error();
      report.history = terminal as RecoveryReport["history"]; report.codes.push("HISTORY_MATCHED");
    } catch { report.history = "unavailable"; report.nextAction = "keep-records"; report.codes.push("HISTORY_UNAVAILABLE"); }
    if (inspectTaskRecovery(root, chat, project).report.evidenceHash !== report.evidenceHash) {
      report.records = "inconsistent"; report.nextAction = "keep-records"; report.codes.push("EVIDENCE_CHANGED");
    }
  }
  return report;
}

// Explicit disposition, separate from read-only inspection. Only a v2 attempt
// proven never launched can bypass engine-history verification. The existing
// lock owner/never-applied checks still decide whether its lock can be released.
export async function abandonUnstartedTask(root: string, chat: Chat, project: Project, guard: WindowsFileGuard): Promise<boolean> {
  const first = inspectTaskRecovery(root, chat, project);
  if (!first.unstarted || first.report.nextAction !== "abandon-isolated") return false;
  if (chat.execution !== "reconcile" || inspectTaskRecovery(root, chat, project).report.evidenceHash !== first.report.evidenceHash) throw new Error("TASK_ABANDON_RECONCILE_REQUIRED");
  const outcome = unstartedOutcome(first.report.provider, first.report.model), file = privatePath(first.unstarted.root, "outcome.json");
  if (existsSync(file)) { if (readPrivate(first.unstarted.root, "outcome.json") !== outcome) throw new Error("TASK_ABANDON_RECONCILE_REQUIRED"); }
  else {
    const fd = openSync(file, "wx", 0o600);
    try { writeFileSync(fd, outcome); fsyncSync(fd); } finally { closeSync(fd); }
  }
  // This disposition records only the already-proven absence of a launch. It
  // does not close a project lock or mark the chat stopped. Persist it before
  // touching the lock, so interruption is resumable without inventing history.
  writePrivate(root, `tasks/${chat.id}/outcome.json`, outcome);
  if (!inspectTaskRecovery(root, chat, project).unstarted) throw new Error("TASK_ABANDON_RECONCILE_REQUIRED");
  await abandonStoppedIsolatedWorkspace(project.path, path.join(root, "reviews"), first.unstarted.taskDirectory, guard);
  return true;
}

function reportFile(root: string, chat: Chat) {
  if (!uuid(chat.id)) throw new Error("RECOVERY_IDENTITY_INVALID");
  return `recovery/${chat.id}.json`;
}
export function saveRecoveryReport(root: string, chat: Chat, report: RecoveryReport) {
  if (!validRecoveryReport(report) || report.chatId !== chat.id || report.projectId !== chat.projectId || report.provider !== (chat.provider ?? "deepseek")) throw new Error("RECOVERY_REPORT_INVALID");
  privatePath(root, ".recovery-root-check");
  const directory = path.join(root, "recovery"); if (!existsSync(directory)) mkdirSync(directory);
  writePrivate(root, reportFile(root, chat), JSON.stringify(report));
}
export function readRecoveryReport(root: string, chat: Chat): RecoveryReport | null {
  try {
    const value: unknown = JSON.parse(readPrivate(root, reportFile(root, chat), 16 * 1024));
    if (!validRecoveryReport(value) || value.chatId !== chat.id || value.projectId !== chat.projectId || value.provider !== (chat.provider ?? "deepseek")) throw new Error("RECOVERY_REPORT_INVALID");
    return value;
  } catch (error) { if (missing(error)) return null; throw new Error("RECOVERY_REPORT_INVALID"); }
}
export function deleteRecoveryReport(root: string, chat: Chat) {
  try { const file = privatePath(root, reportFile(root, chat)); if (existsSync(file)) unlinkSync(file); }
  catch (error) { if (!missing(error)) throw error; }
}
