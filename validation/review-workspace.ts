import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, realpathSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { acquireProjectWriteLock, projectWriteLockId } from "./project-write-lock.js";
import { type CapturedTree, type CapturedWriteScope, contentHash, isRootIdentity, WindowsFileGuard } from "./windows-file-guard.js";
import { inspectApplyJournal } from "./apply-journal.js";
import { privatePath, readPrivate } from "./private-files.js";
import { planReviewHunks, REVIEW_HUNK_VERSION } from "./review-hunks.js";
import { validWritableSubdirectory } from "./project-tool-policy.js";
import { isObject } from "./rpc.js";
import type { AppliedHunks } from "../src/shared/contracts.js";
import { REVIEW_CHANGE_LIMIT } from "../src/shared/project-limits.js";

export type ReviewChange = { relative: string; before: string | null; after: string | null; kind: "add" | "modify" | "delete" };
export type FileOutcome = { relative: string; status: "applied" | "conflict" | "refused" | "needs-reconcile"; code?: string; appliedHunks?: AppliedHunks };
export type Review = { id: string; changes: ReviewChange[]; excluded: string[]; readOnlyAssets: string[]; readOnlyDirectories: string[]; verificationLocation: "isolated-copy";
  writeScope?: CapturedWriteScope };
export type ReviewApplyHooks = { rootIdentity: string; writeScope?: CapturedWriteScope; begin: (change: ReviewChange, before: Buffer | null) => string; finish: (token: string, outcome: FileOutcome) => void };
export type ReviewHunkSelection = { relative: string; planId: string; hunks: readonly string[] };

function persist(file: string, bytes: string | Buffer) {
  const fd = openSync(file, "wx", 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}
function contents(tree: CapturedTree): Map<string, Buffer> {
  const result = new Map<string, Buffer>(), seen = new Set<string>();
  for (const entry of tree.files) {
    const parts = entry.relative.split("/");
    if (parts.some(part => !part || part === "." || part === ".." || /[\\:\x00-\x1f]/.test(part)) || seen.has(entry.relative.toLowerCase())) throw new Error("REVIEW_PATH_INVALID");
    const bytes = Buffer.from(entry.base64, "base64");
    if (contentHash(bytes) !== entry.sha256) throw new Error("REVIEW_CONTENT_CHANGED");
    seen.add(entry.relative.toLowerCase()); result.set(entry.relative, bytes);
  }
  return result;
}

// py_compile writes bytecode even under -B. Never copy new bytecode to a
// project, or hide a modification to a file that was already in the baseline.
export function reviewFiles(tree: CapturedTree, original: Set<string>) {
  const sources = new Set(tree.files.filter(f => f.kind === "text").map(f => f.relative));
  return tree.files.filter(file => {
    const match = /^(.*\/)?__pycache__\/([^/]+)\.cpython-312(?:\.opt-[12])?\.pyc$/.exec(file.relative);
    return !match || original.has(file.relative.toLowerCase()) || file.kind !== "binary" ||
      !sources.has((match[1] ?? "") + match[2] + ".py") ||
      Buffer.from(file.base64, "base64").subarray(0, 4).toString("hex") !== "cb0d0d0a";
  });
}

function changesBetween(before: Map<string, Buffer>, after: Map<string, Buffer>): ReviewChange[] {
  const changes: ReviewChange[] = [];
  for (const relative of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const oldBytes = before.get(relative), newBytes = after.get(relative);
    const oldHash = oldBytes === undefined ? null : contentHash(oldBytes), newHash = newBytes === undefined ? null : contentHash(newBytes);
    if (oldHash !== newHash) changes.push({ relative, before: oldHash, after: newHash, kind: oldHash === null ? "add" : newHash === null ? "delete" : "modify" });
  }
  return changes;
}
function validWriteScope(value: unknown, marker: string): value is CapturedWriteScope {
  return isObject(value) && Object.keys(value).length === 2 && validWritableSubdirectory(value.relative, marker) &&
    isRootIdentity(value.identity) && value.identity.length === 40;
}
function sameWriteScope(left: CapturedWriteScope, right: CapturedWriteScope | undefined) {
  return !!right && left.relative === right.relative && left.identity === right.identity;
}
function scopeMetadata(scope: CapturedWriteScope) {
  return ["package.json", "package-lock.json", "npm-shrinkwrap.json"].map(file => `${scope.relative}/${file}`.toLowerCase());
}
function changesFitScope(changes: readonly ReviewChange[], scope: CapturedWriteScope) {
  const prefix = `${scope.relative.toLowerCase()}/`, protectedFiles = scopeMetadata(scope);
  return changes.every(({ relative }) => {
    const lower = relative.toLowerCase();
    return lower.startsWith(prefix) && !protectedFiles.includes(lower);
  });
}
function reviewReadOnlyAssets(baseline: CapturedTree, scope: CapturedWriteScope | undefined) {
  const binaries = baseline.files.filter(file => file.kind === "binary").map(file => file.relative);
  if (!scope) return binaries;
  const metadata = new Set(scopeMetadata(scope));
  return [...new Set([...binaries, ...baseline.files.filter(file => metadata.has(file.relative.toLowerCase())).map(file => file.relative)])];
}
function reviewIdentity(taskId: string, changes: ReviewChange[], rootIdentity: string | undefined, scope: CapturedWriteScope | undefined) {
  return contentHash(JSON.stringify({ taskId, changes, ...(scope ? { rootIdentity, writeScope: scope } : {}) }));
}
type Lifecycle = { active: boolean; unresolved: boolean; sealing: boolean };
function requireActive(state: Lifecycle) { if (!state.active || state.unresolved || state.sealing) throw new Error("REVIEW_RECONCILE_REQUIRED"); }
function planFileHunks(review: Review, relative: string, before: Map<string, Buffer>, frozen: Map<string, Buffer>) {
  const change = review.changes.find(item => item.relative === relative), original = before.get(relative), candidate = frozen.get(relative);
  if (change?.kind !== "modify" || !original || !candidate) throw new Error("REVIEW_HUNKS_UNAVAILABLE");
  return planReviewHunks(review.id, relative, original, candidate);
}
function reviewAccess(root: string, privateDir: string, guard: WindowsFileGuard, lock: ReturnType<typeof acquireProjectWriteLock>,
  state: Lifecycle, getReview: () => Review | undefined, before: Map<string, Buffer>, getFrozen: () => Map<string, Buffer>,
  originalRootIdentity: string | undefined, writeScope: CapturedWriteScope | undefined, completed = new Set<string>()) {
  const journal = path.join(privateDir, "apply.jsonl");
  function record(value: object) {
    privatePath(privateDir, "apply.jsonl");
    const fd = openSync(journal, "a");
    try { writeFileSync(fd, JSON.stringify(value) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  }
  return {
    record,
    previewHunks(reviewId: string, relative: string) {
      requireActive(state);
      const sealed = getReview();
      if (!sealed || sealed.id !== reviewId || completed.has(relative)) throw new Error("REVIEW_SELECTION_INVALID");
      if (!originalRootIdentity) throw new Error("REVIEW_HUNKS_UNAVAILABLE");
      return planFileHunks(sealed, relative, before, getFrozen()).view;
    },
    async apply(reviewId: string, selected: readonly string[], onLocked?: () => void, hooks?: ReviewApplyHooks, hunkSelection?: ReviewHunkSelection, automatic?: AbortSignal): Promise<FileOutcome[]> {
      requireActive(state);
      const sealed = getReview(), frozen = getFrozen();
      if (!sealed || sealed.id !== reviewId || new Set(selected).size !== selected.length || selected.length === 0 ||
        selected.some(relative => !sealed.changes.some(change => change.relative === relative) || completed.has(relative))) throw new Error("REVIEW_SELECTION_INVALID");
      if (originalRootIdentity && hooks && originalRootIdentity !== hooks.rootIdentity) throw new Error("REVIEW_PROJECT_CHANGED");
      if (writeScope && hooks && !sameWriteScope(writeScope, hooks.writeScope)) throw new Error("REVIEW_SCOPE_CHANGED");
      const hunkPlan = hunkSelection && (() => {
        if (!originalRootIdentity || selected.length !== 1 || selected[0] !== hunkSelection.relative) throw new Error("REVIEW_HUNKS_UNAVAILABLE");
        const plan = planFileHunks(sealed, hunkSelection.relative, before, frozen);
        return { ...plan.choose(hunkSelection.planId, hunkSelection.hunks), total: plan.view.hunks.length };
      })();
      const outcomes: FileOutcome[] = [];
      if (automatic) {
        // Check the entire baseline before starting the journal. The guard also
        // rechecks each target under lock in case of later concurrent edits.
        if (!originalRootIdentity || !hooks || hunkSelection || completed.size || selected.length !== sealed.changes.length ||
            sealed.changes.some(change => change.kind === "delete")) throw new Error("REVIEW_AUTO_REFUSED");
        const scoped = writeScope && await guard.captureScoped(root, writeScope.relative);
        const current = scoped || await guard.capture(root);
        if (current.rootIdentity !== originalRootIdentity || (writeScope && !sameWriteScope(writeScope, scoped?.scope)) ||
            changesBetween(before, contents(current)).length) throw new Error("REVIEW_AUTO_CONFLICT");
      }
      for (const relative of selected) {
        if (automatic?.aborted) break;
        const proposal = sealed.changes.find(item => item.relative === relative)!;
        const target = hunkPlan?.contents ?? frozen.get(relative) ?? null;
        const change = hunkPlan ? { ...proposal, after: contentHash(hunkPlan.contents) } : proposal;
        if (hunkPlan && change.before === change.after) throw new Error("REVIEW_HUNKS_CHANGED");
        const intent = { type: "intent", reviewId, ...change, ...(hunkPlan && hunkSelection ? { selection: {
          version: REVIEW_HUNK_VERSION, proposalAfter: proposal.after, planId: hunkSelection.planId, hunks: hunkPlan.selectedIds,
        } } : {}) };
        if (hunkPlan && Buffer.byteLength(readPrivate(privateDir, "apply.jsonl")) + Buffer.byteLength(JSON.stringify(intent)) + 4096 > 1024 * 1024) {
          throw new Error("REVIEW_HUNKS_UNAVAILABLE");
        }
        // Persist intent before any original-project write. Unknown results retain
        // the lock and cannot be suspended, replayed, discarded or silently retried.
        state.unresolved = true;
        let resultRecorded = false;
        try {
          record(intent);
          const ticket = hooks?.begin(change, before.get(relative) ?? null);
          const outcome = writeScope
            ? await guard.apply(root, relative, change.before, target, onLocked, originalRootIdentity, writeScope)
            : await guard.apply(root, relative, change.before, target, onLocked, originalRootIdentity ?? hooks?.rootIdentity);
          const noWrite = outcome.status === "conflict" || outcome.status === "refused" && outcome.mayHaveChanged === false &&
            ["GUARD_MISSING", "GUARD_EXISTS", "GUARD_OPEN_REFUSED", "GUARD_TYPE_REFUSED", "GUARD_EXCLUDED", "GUARD_PATH_REFUSED", "GUARD_PATH_ALIAS_REFUSED", "GUARD_FINAL_PATH_FAILED", "GUARD_ROOT_CHANGED", "GUARD_SCOPE_CHANGED", "GUARD_SCOPE_MISSING"].includes(outcome.code ?? "");
          const directoryChanged = noWrite && ["GUARD_ROOT_CHANGED", "GUARD_SCOPE_CHANGED", "GUARD_SCOPE_MISSING"].includes(outcome.code ?? "");
          const final: FileOutcome = { relative, status: outcome.status === "applied" ? "applied" : directoryChanged ? "conflict" : noWrite ? outcome.status : "needs-reconcile", ...(outcome.code ? { code: outcome.code } : {}) };
          record({ type: "result", reviewId, ...final });
          resultRecorded = true;
          if (hooks && ticket) hooks.finish(ticket, final);
          outcomes.push(final.status === "applied" && hunkPlan ? { ...final, appliedHunks: { selected: hunkPlan.selectedIds.length, total: hunkPlan.total } } : final);
          if (final.status === "needs-reconcile") break;
          state.unresolved = false; completed.add(relative);
          if (directoryChanged || (automatic && final.status !== "applied")) break;
        } catch {
          outcomes.push({ relative, status: "needs-reconcile" });
          if (!resultRecorded) try { record({ type: "result", reviewId, relative, status: "needs-reconcile" }); } catch { /* intent remains */ }
          break;
        }
      }
      return outcomes;
    },
    suspend() {
      requireActive(state);
      const review = getReview(); if (!review) throw new Error("REVIEW_NOT_SEALED");
      saveSuspension(privateDir, review.id);
      lock.release(); state.active = false;
    },
    close() {
      if (!state.active) throw new Error("REVIEW_ALREADY_CLOSED");
      requireActive(state); record({ type: "closed" }); lock.release(); state.active = false;
    },
    journal() { return readPrivate(privateDir, "apply.jsonl"); },
  };
}

// Only a completed, orderly suspended review can be reopened. A crash with an
// active lock or incomplete journal is deliberately not treated as a handoff.
export function restoreReviewWorkspace(project: string, state: string, taskDirectory: string, expectedReviewId: string,
  guard: WindowsFileGuard, currentRootIdentity?: string, currentWriteScope?: CapturedWriteScope) {
  const root = realpathSync(project), storage = realpathSync(state), taskId = path.basename(taskDirectory);
  if (!/^[a-f0-9-]{36}$/.test(taskId) || path.resolve(taskDirectory).toLowerCase() !== path.join(storage, taskId).toLowerCase()) throw new Error("REVIEW_STORAGE_INVALID");
  const privateDir = path.join(taskDirectory, "private");
  if (!existsSync(privatePath(privateDir, "suspended.json"))) throw new Error("REVIEW_RECONCILE_REQUIRED");
  const suspension = JSON.parse(readPrivate(privateDir, "suspended.json"));
  if (suspension.version !== 1 || suspension.reviewId !== expectedReviewId) throw new Error("REVIEW_RECONCILE_REQUIRED");
  const read = (file: string) => {
    const text = readPrivate(privateDir, file, file.endsWith("jsonl") ? 1024 * 1024 : 24 * 1024 * 1024);
    if (contentHash(text) !== suspension.hashes?.[file]) throw new Error("REVIEW_CONTENT_CHANGED");
    return text;
  };
  const baseline = JSON.parse(read("baseline.json")), captured = JSON.parse(read("frozen.json"));
  const sealed: Review = JSON.parse(read("review.json")), journal = read("apply.jsonl");
  if (inspectApplyJournal(journal, new Map()).length) throw new Error("REVIEW_RECONCILE_REQUIRED");
  const records = journal.trimEnd().split("\n").map(line => JSON.parse(line));
  const rootMarker = `.lcodex-root-${taskId}`, originalRootIdentity = baseline.rootIdentity;
  let writeScope: CapturedWriteScope | undefined;
  if (baseline.version === 3) {
    const scope: unknown = baseline.writeScope;
    if (!isRootIdentity(originalRootIdentity) || originalRootIdentity.length !== 40 || !validWriteScope(scope, rootMarker) ||
      !validWriteScope(sealed.writeScope, rootMarker) || !validWriteScope(records[0].writeScope, rootMarker) ||
      !sameWriteScope(scope, sealed.writeScope) || !sameWriteScope(scope, records[0].writeScope) ||
      records[0].rootIdentity !== originalRootIdentity) throw new Error("REVIEW_CONTENT_CHANGED");
    writeScope = Object.freeze({ relative: scope.relative, identity: scope.identity });
  } else {
    const hasScope = [baseline, sealed, records[0]].some(value => Object.hasOwn(value, "writeScope"));
    const legacy = baseline.version === undefined && originalRootIdentity === undefined && records[0].rootIdentity === undefined;
    const rootBound = baseline.version === 2 && isRootIdentity(originalRootIdentity) && records[0].rootIdentity === originalRootIdentity;
    if (hasScope || !legacy && !rootBound) throw new Error("REVIEW_CONTENT_CHANGED");
  }
  const before = contents(baseline), frozen = contents(captured), changes = changesBetween(before, frozen);
  const id = reviewIdentity(taskId, changes, originalRootIdentity, writeScope);
  if (baseline.taskId !== taskId || captured.id !== id || sealed.id !== id || expectedReviewId !== id ||
    JSON.stringify(changes) !== JSON.stringify(sealed.changes) || changes.some(change => sealed.readOnlyAssets.includes(change.relative)) ||
    writeScope && (!changesFitScope(changes, writeScope) || JSON.stringify(sealed.readOnlyAssets) !== JSON.stringify(reviewReadOnlyAssets(baseline, writeScope)))) throw new Error("REVIEW_CONTENT_CHANGED");
  if (records[0]?.taskId !== taskId || records[0]?.projectId !== baseline.projectId ||
    records.some(record => record.type === "closed" || record.reviewId && record.reviewId !== id)) throw new Error("REVIEW_RECONCILE_REQUIRED");
  if (writeScope && (currentRootIdentity !== originalRootIdentity || !sameWriteScope(writeScope, currentWriteScope))) throw new Error("REVIEW_SCOPE_CHANGED");
  if (currentRootIdentity && originalRootIdentity && currentRootIdentity !== originalRootIdentity) throw new Error("REVIEW_PROJECT_CHANGED");
  const completed = new Set<string>();
  const selections = new Map<string, AppliedHunks>();
  const outcomes: FileOutcome[] = [];
  for (const record of records) {
    if (record.type === "intent") {
      const change = changes.find(change => change.relative === record.relative);
      if (!change || change.before !== record.before) throw new Error("REVIEW_JOURNAL_INVALID");
      if (record.selection === undefined) {
        if (change.after !== record.after) throw new Error("REVIEW_JOURNAL_INVALID");
      } else {
        const selection = record.selection;
        try {
          if (!originalRootIdentity || !selection || typeof selection !== "object" || Object.keys(selection).length !== 4 ||
            selection.version !== REVIEW_HUNK_VERSION || selection.proposalAfter !== change.after ||
            typeof selection.planId !== "string" || !Array.isArray(selection.hunks)) throw new Error();
          const plan = planFileHunks(sealed, record.relative, before, frozen);
          const chosen = plan.choose(selection.planId, selection.hunks);
          if (JSON.stringify(chosen.selectedIds) !== JSON.stringify(selection.hunks) || contentHash(chosen.contents) !== record.after) throw new Error();
          selections.set(record.relative, { selected: chosen.selectedIds.length, total: plan.view.hunks.length });
        } catch { throw new Error("REVIEW_JOURNAL_INVALID"); }
      }
    }
    if (record.type === "result") {
      completed.add(record.relative);
      const appliedHunks = record.status === "applied" ? selections.get(record.relative) : undefined;
      outcomes.push({ relative: record.relative, status: record.status, ...(appliedHunks ? { appliedHunks } : {}) });
    }
  }
  const lock = acquireProjectWriteLock(storage, root, taskId);
  try {
    if (lock.projectId !== baseline.projectId) throw new Error("REVIEW_PROJECT_CHANGED");
    // Consume handoff only after exclusively acquiring the project. If this
    // coordinator now crashes, the new lock blocks automatic recovery again.
    unlinkSync(privatePath(privateDir, "suspended.json"));
    const lifecycle: Lifecycle = { active: true, unresolved: false, sealing: false };
    const { record: _record, ...access } = reviewAccess(root, privateDir, guard, lock, lifecycle, () => sealed, before, () => frozen, originalRootIdentity, writeScope, completed);
    return { workspace: path.join(taskDirectory, "workspace"), taskDirectory, rootMarker, ...(writeScope ? { writeScope } : {}),
      originalRootIdentity, readOnlyAssets: sealed.readOnlyAssets, readOnlyDirectories: sealed.readOnlyDirectories, review: structuredClone(sealed), outcomes,
      async seal(): Promise<Review> { throw new Error("REVIEW_ALREADY_SEALED"); }, ...access };
  } catch (error) { lock.release(); throw error; }
}

// A bounded P1 coordinator, not a renderer-accessible arbitrary filesystem API.
// Caller must enforce OS sandbox isolation and verify engine/process termination
// before seal(); keeping baseline and frozen content outside cwd alone is insufficient.
export async function prepareReviewWorkspace(project: string, state: string, guard: WindowsFileGuard, writableSubdirectory?: string,
  dependenciesMode: "copy" | "omit" = "copy") {
  const root = realpathSync(project), storage = realpathSync(state);
  const relativeStorage = path.relative(root, storage);
  if (!relativeStorage.startsWith(".." + path.sep) && relativeStorage !== ".." && !path.isAbsolute(relativeStorage)) throw new Error("REVIEW_STORAGE_INSIDE_PROJECT");
  const disk = statfsSync(storage);
  if (disk.bavail * disk.bsize < 5 * 1024 ** 3) throw new Error("REVIEW_DISK_LOW");
  const taskId = randomUUID(), lock = acquireProjectWriteLock(storage, root, taskId), taskDirectory = path.join(storage, taskId);
  const lifecycle: Lifecycle = { active: true, unresolved: false, sealing: false };
  let sealed: Review | undefined;
  let frozen = new Map<string, Buffer>();
  try {
    const rootMarker = `.lcodex-root-${taskId}`;
    const scoped = writableSubdirectory === undefined ? undefined : await guard.captureScoped(root, writableSubdirectory);
    const baseline = scoped ?? await guard.capture(root), before = contents(baseline);
    if (!isRootIdentity(baseline.rootIdentity)) throw new Error("REVIEW_PROJECT_CHANGED");
    const originalRootIdentity = baseline.rootIdentity;
    if (scoped && (!validWriteScope(scoped.scope, rootMarker) || scoped.scope.relative !== writableSubdirectory)) throw new Error("REVIEW_SCOPE_CHANGED");
    const writeScope = scoped ? Object.freeze({ relative: scoped.scope.relative, identity: scoped.scope.identity }) : undefined;
    const readOnlyAssets = reviewReadOnlyAssets(baseline, writeScope);
    const dependencyRoot = path.join(root, "node_modules");
    const dependencies = dependenciesMode === "copy" && existsSync(dependencyRoot) ? await guard.captureDependencies(dependencyRoot) : undefined;
    if (dependencies?.excluded.length) throw new Error("REVIEW_DEPENDENCY_SENSITIVE_CONTENT");
    const dependencyFiles = dependencies ? contents(dependencies) : undefined;
    const dependencyFingerprint = (tree: CapturedTree) => contentHash(JSON.stringify(tree.files.map(file => [file.relative, file.sha256]).sort()));
    const dependencyHash = dependencies ? dependencyFingerprint(dependencies) : undefined;
    const readOnlyDirectories = dependencies ? ["node_modules"] : [];
    mkdirSync(taskDirectory);
    const workspace = path.join(taskDirectory, "workspace"), privateDir = path.join(taskDirectory, "private");
    mkdirSync(workspace); mkdirSync(privateDir);
    persist(path.join(privateDir, "baseline.json"), JSON.stringify({ version: writeScope ? 3 : 2, taskId, projectId: lock.projectId,
      rootIdentity: originalRootIdentity, ...(writeScope ? { writeScope } : {}), files: baseline.files, excluded: baseline.excluded }));
    for (const [relative, bytes] of before) {
      const destination = path.join(workspace, relative); mkdirSync(path.dirname(destination), { recursive: true }); persist(destination, bytes);
    }
    if (dependencyFiles) {
      mkdirSync(path.join(workspace, "node_modules"));
      persist(path.join(privateDir, "dependencies.json"), JSON.stringify({ sha256: dependencyHash, files: dependencies!.files.map(({ relative, sha256 }) => ({ relative, sha256 })) }));
      for (const [relative, bytes] of dependencyFiles) {
        const destination = path.join(workspace, "node_modules", relative); mkdirSync(path.dirname(destination), { recursive: true }); persist(destination, bytes);
      }
    }
    const markerContent = taskId + "\n";
    persist(path.join(workspace, rootMarker), markerContent);
    const journal = path.join(privateDir, "apply.jsonl");
    persist(journal, JSON.stringify({ type: "created", taskId, projectId: lock.projectId,
      rootIdentity: originalRootIdentity, ...(writeScope ? { writeScope } : {}) }) + "\n");
    const { record, ...access } = reviewAccess(root, privateDir, guard, lock, lifecycle, () => sealed, before, () => frozen, originalRootIdentity, writeScope);
    return {
      workspace, taskDirectory, rootMarker, originalRootIdentity, ...(writeScope ? { writeScope } : {}), readOnlyAssets: [...readOnlyAssets], readOnlyDirectories, ...access,
      async seal(): Promise<Review> {
        requireActive(lifecycle); if (sealed) throw new Error("REVIEW_ALREADY_SEALED");
        lifecycle.sealing = true;
        try {
        const captured = await guard.captureWorkspace(workspace, taskId);
        if (captured.excluded.some(relative => !(dependencies && relative.toLowerCase() === "node_modules"))) throw new Error("REVIEW_EXCLUDED_CHANGE");
        if (dependencies) {
          const currentDependencies = await guard.captureDependencies(path.join(workspace, "node_modules"));
          if (currentDependencies.excluded.length || dependencyFingerprint(currentDependencies) !== dependencyHash) throw new Error("REVIEW_DEPENDENCY_CHANGED");
        }
        const snapshot = sealFiles(taskDirectory, baseline, captured, writeScope, readOnlyDirectories);
        frozen = snapshot.frozen;
        sealed = snapshot.review;
        record({ type: "sealed", reviewId: sealed.id });
        return structuredClone(sealed);
        } finally { lifecycle.sealing = false; }
      },
    };
  } catch (error) { lock.release(); throw error; }
}

function saveSuspension(privateDir: string, reviewId: string) {
  const files = ["baseline.json", "frozen.json", "review.json", "apply.jsonl"];
  const hashes = Object.fromEntries(files.map(file => [file, contentHash(readPrivate(privateDir, file, file.endsWith("jsonl") ? 1024 * 1024 : 24 * 1024 * 1024))]));
  persist(privatePath(privateDir, "suspended.json"), JSON.stringify({ version: 1, reviewId: reviewId, hashes }));
}

function sealFiles(taskDirectory: string, baseline: CapturedTree, captured: CapturedTree, writeScope: CapturedWriteScope | undefined,
  readOnlyDirectories: string[]) {
  const taskId = path.basename(taskDirectory), privateDir = path.join(taskDirectory, "private");
  const originalRootIdentity = baseline.rootIdentity, before = contents(baseline);
  const rootMarker = `.lcodex-root-${taskId}`, markerContent = taskId + "\n";
  const assets = new Set(baseline.files.filter(file => file.kind === "binary").map(file => file.relative));
  const readOnlyAssets = reviewReadOnlyAssets(baseline, writeScope);
  captured.files = reviewFiles(captured, new Set([...before.keys()].map(name => name.toLowerCase())));
  const frozen = contents(captured);
  if (captured.files.some(file => file.kind === "binary" && !assets.has(file.relative)) || [...assets].some(relative =>
    !frozen.has(relative) || contentHash(frozen.get(relative)!) !== contentHash(before.get(relative)!))) throw new Error("REVIEW_BINARY_CHANGE");
  if (frozen.get(rootMarker)?.toString("utf8") !== markerContent) throw new Error("REVIEW_ROOT_MARKER_CHANGED");
  frozen.delete(rootMarker);
  const changes = changesBetween(before, frozen);
  if (changes.length > REVIEW_CHANGE_LIMIT) throw new Error("REVIEW_CHANGE_LIMIT");
  if (writeScope && !changesFitScope(changes, writeScope)) throw new Error("REVIEW_SCOPE_UNSUPPORTED");
  const id = reviewIdentity(taskId, changes, originalRootIdentity, writeScope);
  const sealed: Review = { id, changes, excluded: baseline.excluded, readOnlyAssets: [...readOnlyAssets], readOnlyDirectories, verificationLocation: "isolated-copy",
    ...(writeScope ? { writeScope } : {}) };
  persist(path.join(privateDir, "frozen.json"), JSON.stringify({ id, files: captured.files.filter(file => file.relative !== rootMarker) }));
  persist(path.join(privateDir, "review.json"), JSON.stringify(sealed));
  return { review: sealed, frozen };
}

// Explicit recovery only, after the engine independently confirms completion.
// Stale locks are never adopted on startup or after any original-file intent.
export async function recoverUnsealedReview(project: string, state: string, taskDirectory: string, guard: WindowsFileGuard) {
  const storage = realpathSync(state), taskId = path.basename(taskDirectory), projectId = projectWriteLockId(realpathSync(project));
  if (!/^[a-f0-9-]{36}$/.test(taskId) || path.resolve(taskDirectory).toLowerCase() !== path.join(storage,taskId).toLowerCase())
    throw new Error("REVIEW_STORAGE_INVALID");
  const privateDir = path.join(taskDirectory, "private"), lockName = projectId + ".lock";
  const baselineText = readPrivate(taskDirectory, "private/baseline.json", 24 * 1024 * 1024);
  const baseline = JSON.parse(baselineText);
  const journal = readPrivate(taskDirectory, "private/apply.jsonl");
  const initial = JSON.parse(journal);
  if (initial.type !== "created" || initial.projectId !== projectId || initial.taskId !== taskId ||
      baseline.version !== 2 || baseline.writeScope || initial.writeScope || baseline.taskId !== taskId || baseline.projectId !== projectId ||
      !isRootIdentity(baseline.rootIdentity) || initial.rootIdentity !== baseline.rootIdentity ||
      ["dependencies.json","abandoned.json","review.json","frozen.json","suspended.json"].some(file=>existsSync(privatePath(privateDir,file))))
    throw new Error("REVIEW_RECONCILE_REQUIRED");
  const lockText = readPrivate(storage, lockName), lock = JSON.parse(lockText);
  if (lock.version !== 1 || lock.ownerTaskId !== taskId || lock.projectId !== projectId || !Number.isSafeInteger(lock.pid) || lock.pid <= 0 || typeof lock.token !== "string")
    throw new Error("PROJECT_LOCK_OWNERSHIP_CHANGED");
  let ended = false;
  try { process.kill(lock.pid, 0); } catch (error) { ended = (error as NodeJS.ErrnoException).code === "ESRCH"; }
  if (!ended) throw new Error("PROJECT_LOCK_OWNER_ACTIVE");
  const original = await guard.capture(project);
  if (original.rootIdentity !== baseline.rootIdentity || changesBetween(contents(baseline),contents(original)).length)
    throw new Error("REVIEW_PROJECT_CHANGED");
  const captured = await guard.captureWorkspace(path.join(taskDirectory, "workspace"), taskId);
  if (captured.excluded.length) throw new Error("REVIEW_EXCLUDED_CHANGE");
  if (readPrivate(storage,lockName) !== lockText || readPrivate(privateDir,"apply.jsonl") !== journal ||
      readPrivate(privateDir,"baseline.json",24*1024*1024) !== baselineText) throw new Error("REVIEW_CONTENT_CHANGED");
  const { review } = sealFiles(taskDirectory, baseline, captured, undefined, []);
  const fd = openSync(privatePath(privateDir,"apply.jsonl"), "a");
  try { writeFileSync(fd, JSON.stringify({type:"sealed", reviewId:review.id}) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  saveSuspension(privateDir, review.id);
  const released = await guard.apply(storage, lockName, contentHash(lockText), null);
  if (released.status !== "applied") throw new Error("PROJECT_LOCK_RELEASE_RECONCILE_REQUIRED");
  return review.id;
}
