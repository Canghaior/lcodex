import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import type { Project, UndoFile, UndoPreview } from "../../shared/contracts.js";
import { REVIEW_CHANGE_LIMIT } from "../../shared/project-limits.js";
import type { FileOutcome, ReviewChange } from "../../../validation/review-workspace.js";
import { acquireProjectWriteLock } from "../../../validation/project-write-lock.js";
import { readPrivate, writePrivate } from "../../../validation/private-files.js";
import { validWritableSubdirectory } from "../../../validation/project-tool-policy.js";
import { contentHash, type ApplyResult, type CapturedTree, type CapturedWriteScope, type WindowsFileGuard } from "../../../validation/windows-file-guard.js";

type SavedFile = ReviewChange & { content: string | null; status: "ready" | "restored" | "conflict" | "refused" };
type Receipt = { taskId: string; reviewId: string; rootIdentity: string; files: SavedFile[]; writeScope?: CapturedWriteScope | null };
type Application = { type: "application"; taskId: string; reviewId: string; rootIdentity: string; file: SavedFile; writeScope?: CapturedWriteScope | null };
type Restoration = { type: "restore"; relative: string | null };
type RecordValue = { version: 1 | 2; projectId: string; projectPath: string; canonicalRoot: string; projectHash: string;
  generation: number; receipt: Receipt | null; pending: Application | Restoration | null };
type Location = { project: Project; root: string; hash: string; directory: string };
type Loaded = { record: RecordValue; revision: string };
type ProjectLock = ReturnType<typeof acquireProjectWriteLock>;
type Capture = CapturedTree & { scope?: CapturedWriteScope };
type UndoGuard = Pick<WindowsFileGuard, "capture" | "apply"> & Partial<Pick<WindowsFileGuard, "captureScoped">>;

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{64}$/;
const rootId = /^[a-f0-9]{40}$/;
const maxFileBytes = 1024 * 1024;
const maxReceiptBytes = 16 * 1024 * 1024;
const maxRecordBytes = 48 * 1024 * 1024;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const samePath = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const exact = (value: Record<string, unknown>, fields: string[]) => Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
function refused(): never { throw new Error("PROJECT_UNDO_RECONCILE_REQUIRED"); }
function normalizedRealpath(file: string) {
  const resolved = realpathSync.native(file);
  return resolved.startsWith("\\\\?\\") ? resolved.slice(4) : resolved;
}
function entryExists(file: string) {
  try { lstatSync(file); return true; }
  catch (error) { if (object(error) && error.code === "ENOENT") return false; throw error; }
}
function safeDirectory(directory: string) {
  const resolved = path.resolve(directory), parsed = path.parse(resolved);
  let current = parsed.root;
  for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = lstatSync(current);
    if (!info.isDirectory() || info.isSymbolicLink()) refused();
  }
  if (!samePath(normalizedRealpath(resolved), resolved)) refused();
  return resolved;
}
function makeDirectory(parent: string, name: string) {
  safeDirectory(parent);
  const directory = path.join(parent, name);
  try { mkdirSync(directory); }
  catch (error) { if (!object(error) || error.code !== "EEXIST") throw error; }
  return safeDirectory(directory);
}
function relativeName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length < 512 && value.split("/").every(part =>
    part.length > 0 && part !== "." && part !== ".." && !/[\\:\x00-\x1f]/.test(part));
}
function textBytes(content: string) {
  const bytes = Buffer.from(content, "base64");
  if (bytes.toString("base64") !== content || bytes.length > maxFileBytes || bytes.includes(0)) refused();
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { refused(); }
  return bytes;
}
function validFile(value: unknown): value is SavedFile {
  if (!object(value) || !exact(value, ["relative", "before", "after", "kind", "content", "status"]) || !relativeName(value.relative) ||
    !(value.before === null || typeof value.before === "string" && sha.test(value.before)) ||
    !(value.after === null || typeof value.after === "string" && sha.test(value.after)) || value.before === value.after ||
    !["ready", "restored", "conflict", "refused"].includes(String(value.status))) return false;
  if (value.kind !== (value.before === null ? "add" : value.after === null ? "delete" : "modify")) return false;
  if (value.before === null) return value.content === null;
  return typeof value.content === "string" && contentHash(textBytes(value.content)) === value.before;
}
function validWriteScope(value: unknown): value is CapturedWriteScope {
  return object(value) && exact(value, ["relative", "identity"]) && validWritableSubdirectory(value.relative, "") &&
    typeof value.identity === "string" && value.identity.length === 40 && rootId.test(value.identity);
}
function sameWriteScope(left: CapturedWriteScope | null | undefined, right: CapturedWriteScope | null | undefined) {
  return left == null ? right == null : right != null && left.relative === right.relative && left.identity === right.identity;
}
function fileFitsScope(relative: string, scope: CapturedWriteScope) {
  const prefix = scope.relative.toLowerCase() + "/", lower = relative.toLowerCase();
  return lower.startsWith(prefix) && !["package.json", "package-lock.json", "npm-shrinkwrap.json"].some(name => lower === prefix + name);
}
function validReceipt(value: unknown, version: RecordValue["version"]): value is Receipt {
  if (!object(value) || !exact(value, ["taskId", "reviewId", "rootIdentity", "files", ...(version === 2 ? ["writeScope"] : [])]) || typeof value.taskId !== "string" || !uuid.test(value.taskId) ||
    typeof value.reviewId !== "string" || !sha.test(value.reviewId) || typeof value.rootIdentity !== "string" || !rootId.test(value.rootIdentity) ||
    !Array.isArray(value.files) || value.files.length < 1 || value.files.length > REVIEW_CHANGE_LIMIT || !value.files.every(validFile)) return false;
  if (version === 2 && (value.rootIdentity.length !== 40 || value.writeScope !== null && !validWriteScope(value.writeScope))) return false;
  const writeScope = version === 2 ? value.writeScope : null;
  if (validWriteScope(writeScope) && !value.files.every(file => fileFitsScope(file.relative, writeScope))) return false;
  if (new Set(value.files.map(file => file.relative.toLowerCase())).size !== value.files.length) return false;
  return value.files.reduce((total, file) => total + (file.content === null ? 0 : textBytes(file.content).length), 0) <= maxReceiptBytes;
}
function validPending(value: unknown, receipt: Receipt | null, version: RecordValue["version"]): value is Application | Restoration | null {
  if (value === null) return true;
  if (!object(value)) return false;
  if (value.type === "restore") return exact(value, ["type", "relative"]) && receipt !== null &&
    (value.relative === null || receipt.files.some(file => file.relative === value.relative && file.status !== "restored"));
  if (!(value.type === "application" && exact(value, ["type", "taskId", "reviewId", "rootIdentity", "file", ...(version === 2 ? ["writeScope"] : [])]) &&
    typeof value.taskId === "string" && uuid.test(value.taskId) && typeof value.reviewId === "string" && sha.test(value.reviewId) &&
    typeof value.rootIdentity === "string" && rootId.test(value.rootIdentity) && validFile(value.file) && value.file.status === "ready")) return false;
  if (version === 2 && (value.rootIdentity.length !== 40 || value.writeScope !== null && !validWriteScope(value.writeScope))) return false;
  if (version === 2 && validWriteScope(value.writeScope) && !fileFitsScope(value.file.relative, value.writeScope)) return false;
  if (!receipt || receipt.taskId !== value.taskId) return true;
  const pendingFile = value.file;
  return receipt.reviewId === value.reviewId && receipt.rootIdentity === value.rootIdentity &&
    sameWriteScope(receipt.writeScope, version === 2 ? value.writeScope as CapturedWriteScope | null : null) &&
    !receipt.files.some(file => file.relative.toLowerCase() === pendingFile.relative.toLowerCase() || file.status === "restored");
}
function validateRecord(value: unknown, location: Location): asserts value is RecordValue {
  if (!object(value) || !exact(value, ["version", "projectId", "projectPath", "canonicalRoot", "projectHash", "generation", "receipt", "pending"]) ||
    value.version !== 1 && value.version !== 2 || value.projectId !== location.project.id || value.projectPath !== location.project.path ||
    value.canonicalRoot !== location.root || value.projectHash !== location.hash || typeof value.generation !== "number" ||
    !Number.isSafeInteger(value.generation) || value.generation < 1 || !(value.receipt === null || validReceipt(value.receipt, value.version)) ||
    !validPending(value.pending, value.receipt as Receipt | null, value.version)) refused();
}
function action(file: SavedFile): UndoFile["action"] {
  return file.kind === "add" ? "remove-created" : file.kind === "delete" ? "recreate-deleted" : "restore-modified";
}
function previewRevision(revision: string, rootIdentity: string, files: UndoFile[], writeScope?: CapturedWriteScope | null) {
  return digest(JSON.stringify({ revision, rootIdentity, files, ...(writeScope ? { writeScope } : {}) }));
}
function noWrite(outcome: ApplyResult) {
  return outcome.status === "conflict" || outcome.status === "refused" && outcome.mayHaveChanged === false &&
    ["GUARD_MISSING", "GUARD_EXISTS", "GUARD_OPEN_REFUSED", "GUARD_TYPE_REFUSED", "GUARD_EXCLUDED", "GUARD_PATH_REFUSED",
      "GUARD_PATH_ALIAS_REFUSED", "GUARD_FINAL_PATH_FAILED", "GUARD_ROOT_CHANGED"].includes(outcome.code ?? "");
}

// This store is independent of tasks/<chat> and reviews/<task>: deleting a chat
// must not delete the latest project's only retained restoration bytes.
export class ProjectUndo {
  private readonly directory: string;
  private readonly retainedLocks = new Map<string, ProjectLock>();
  constructor(directory: string, private readonly guard: UndoGuard) {
    this.directory = safeDirectory(directory);
  }
  private locate(project: Project): Location {
    if (!uuid.test(project.id) || !path.isAbsolute(project.path) || !/^[a-z]:[\\/]/i.test(project.path)) refused();
    const root = safeDirectory(project.path), hash = digest(root.toLowerCase());
    return { project, root, hash, directory: path.join(this.directory, "project-undo", hash) };
  }
  private load(location: Location): Loaded | undefined {
    const parent = path.join(this.directory, "project-undo");
    if (!entryExists(parent)) return undefined;
    safeDirectory(parent);
    try { lstatSync(location.directory); }
    catch (error) { if (object(error) && error.code === "ENOENT") return undefined; throw error; }
    safeDirectory(location.directory);
    // An existing directory with missing state is an interrupted/corrupt store,
    // not a new empty receipt that may silently replace its previous contents.
    const raw = readPrivate(location.directory, "state.json", maxRecordBytes), value: unknown = JSON.parse(raw);
    validateRecord(value, location);
    return { record: value, revision: digest(raw) };
  }
  private save(location: Location, record: RecordValue) {
    validateRecord(record, location);
    const raw = JSON.stringify(record) + "\n";
    if (Buffer.byteLength(raw) > maxRecordBytes) refused();
    makeDirectory(makeDirectory(this.directory, "project-undo"), location.hash);
    writePrivate(location.directory, "state.json", raw);
    return digest(raw);
  }
  private next(record: RecordValue) {
    if (record.generation >= Number.MAX_SAFE_INTEGER) refused();
    record.generation++;
  }
  private interrupted(project: Project, loaded?: Loaded): UndoPreview {
    const record = loaded?.record, pending = record?.pending;
    const files: UndoFile[] = (record?.receipt?.files ?? []).map(file => ({ relative: file.relative, action: action(file),
      status: file.status === "restored" ? "restored" : "needs-reconcile" }));
    if (pending?.type === "application" && !files.some(file => file.relative === pending.file.relative)) {
      files.push({ relative: pending.file.relative, action: action(pending.file), status: "needs-reconcile" });
    }
    return { projectId: project.id, status: "needs-reconcile", ...(loaded ? { revision: loaded.revision } : {}), files };
  }
  private async capture(location: Location, receipt: Receipt): Promise<Capture> {
    if (!receipt.writeScope) return this.guard.capture(location.root);
    if (!this.guard.captureScoped) refused();
    return this.guard.captureScoped(location.root, receipt.writeScope.relative);
  }
  private describe(location: Location, loaded: Loaded, captured: Capture): UndoPreview {
    const receipt = loaded.record.receipt;
    if (loaded.record.pending) return this.interrupted(location.project, loaded);
    if (!receipt) return { projectId: location.project.id, status: "none", files: [] };
    if (captured.rootIdentity !== receipt.rootIdentity) return this.interrupted(location.project, loaded);
    if (receipt.writeScope && (!validWriteScope(captured.scope) || !sameWriteScope(receipt.writeScope, captured.scope))) return this.interrupted(location.project, loaded);
    const hashes = new Map<string, string>();
    for (const file of captured.files) {
      if (!relativeName(file.relative) || !sha.test(file.sha256) || hashes.has(file.relative.toLowerCase())) refused();
      hashes.set(file.relative.toLowerCase(), file.sha256);
    }
    const files: UndoFile[] = receipt.files.map(file => ({ relative: file.relative, action: action(file), status: file.status === "restored" ? "restored" :
      (hashes.get(file.relative.toLowerCase()) ?? null) === file.after ? "ready" : "conflict" }));
    return { projectId: location.project.id, status: files.every(file => file.status === "restored") ? "finished" : "ready",
      revision: previewRevision(loaded.revision, receipt.rootIdentity, files, receipt.writeScope), files };
  }

  // Called under the existing review lock, after its durable application intent
  // and BEFORE guard.apply: Prepare itself can create directories/empty files.
  beginApplication(project: Project, taskId: string, reviewId: string, change: ReviewChange, before: Buffer | null, rootIdentity: string,
    writeScope?: CapturedWriteScope): string {
    try {
      const location = this.locate(project), loaded = this.load(location);
      if (!uuid.test(taskId) || !sha.test(reviewId) || !rootId.test(rootIdentity) || loaded?.record.pending) refused();
      if (writeScope !== undefined && (!validWriteScope(writeScope) || rootIdentity.length !== 40)) refused();
      const file: SavedFile = { relative: change.relative, before: change.before, after: change.after, kind: change.kind,
        content: before === null ? null : before.toString("base64"), status: "ready" };
      if (!validFile(file) || writeScope && !fileFitsScope(file.relative, writeScope)) refused();
      const previous = loaded?.record.receipt;
      if (previous?.taskId === taskId && (previous.reviewId !== reviewId || previous.rootIdentity !== rootIdentity ||
        !sameWriteScope(previous.writeScope, writeScope) ||
        previous.files.some(entry => entry.relative.toLowerCase() === file.relative.toLowerCase() || entry.status === "restored"))) refused();
      const version = writeScope !== undefined ? 2 : loaded?.record.version ?? 1;
      const scopeFields = version === 2 ? { writeScope: writeScope ? { ...writeScope } : null } : {};
      if (!validReceipt({ taskId, reviewId, rootIdentity, files: previous?.taskId === taskId ? [...previous.files, file] : [file], ...scopeFields }, version)) refused();
      const record: RecordValue = loaded?.record ?? { version, projectId: project.id, projectPath: project.path, canonicalRoot: location.root,
        projectHash: location.hash, generation: 0, receipt: null, pending: null };
      if (record.version === 1 && version === 2) {
        // An old receipt authorizes only its original whole-project semantics.
        // The new scoped application must never lend its scope to those bytes.
        if (record.receipt) record.receipt = { ...record.receipt, writeScope: null };
        record.version = 2;
      }
      this.next(record);
      record.pending = { type: "application", taskId, reviewId, rootIdentity, file, ...scopeFields };
      return this.save(location, record);
    } catch { refused(); }
  }

  finishApplication(project: Project, token: string, outcome: FileOutcome): void {
    try {
      const location = this.locate(project), loaded = this.load(location), pending = loaded?.record.pending;
      if (!loaded || loaded.revision !== token || pending?.type !== "application" || outcome.relative !== pending.file.relative ||
        !["applied", "conflict", "refused", "needs-reconcile"].includes(outcome.status)) refused();
      if (outcome.status === "needs-reconcile") return; // Durable intent remains; no byte-match inference authorizes completion.
      const record = loaded.record;
      if (outcome.status === "applied") {
        const old = record.receipt;
        if (old?.taskId === pending.taskId && (old.reviewId !== pending.reviewId || old.rootIdentity !== pending.rootIdentity ||
          !sameWriteScope(old.writeScope, pending.writeScope))) refused();
        const files = old?.taskId === pending.taskId ? [...old.files, pending.file] : [pending.file];
        record.receipt = { taskId: pending.taskId, reviewId: pending.reviewId, rootIdentity: pending.rootIdentity, files,
          ...(record.version === 2 ? { writeScope: pending.writeScope ?? null } : {}) };
      }
      // The review layer passes conflict/refused only after its strict no-write
      // classification and a durable result. Such attempts preserve the old receipt.
      record.pending = null; this.next(record); this.save(location, record);
    } catch { refused(); }
  }

  async preview(project: Project): Promise<UndoPreview> {
    let loaded: Loaded | undefined;
    try {
      const location = this.locate(project); loaded = this.load(location);
      if (!loaded) return { projectId: project.id, status: "none", files: [] };
      if (loaded.record.pending) return this.interrupted(project, loaded);
      if (!loaded.record.receipt) return { projectId: project.id, status: "none", files: [] };
      // A stale lock after a crash is not evidence that the owner stopped. The
      // same check also prevents advertising undo while a live review owns it.
      if (entryExists(path.join(this.directory, "reviews", `${location.hash}.lock`))) return this.interrupted(project, loaded);
      return this.describe(location, loaded, await this.capture(location, loaded.record.receipt));
    } catch { return this.interrupted(project, loaded); }
  }

  async restore(project: Project, expectedRevision: string): Promise<UndoPreview> {
    const location = this.locate(project);
    let loaded = this.load(location);
    if (!sha.test(expectedRevision) || !loaded) throw new Error("PROJECT_UNDO_CHANGED");
    if (loaded.record.pending || !loaded.record.receipt || this.retainedLocks.has(location.hash)) refused();
    // Use the SAME namespace as prepareReviewWorkspace; a separate undo lock
    // directory would permit a simultaneous project writer.
    const lock = acquireProjectWriteLock(makeDirectory(this.directory, "reviews"), location.root);
    let began = false, released = false;
    const release = () => { if (!released) { released = true; lock.release(); } };
    try {
      const reloaded = this.load(location);
      if (!reloaded || reloaded.record.pending || !reloaded.record.receipt) throw new Error("PROJECT_UNDO_CHANGED");
      loaded = reloaded;
      let captured: Capture;
      try { captured = await this.capture(location, reloaded.record.receipt); }
      catch (error) {
        // No restore intent or native write exists yet. A missing/replaced scope
        // is observable reconciliation, not a reason to rewrite this receipt.
        if (!reloaded.record.receipt.writeScope) throw error;
        release(); return this.interrupted(project, loaded);
      }
      const initial = this.describe(location, loaded, captured);
      if (initial.status === "needs-reconcile") { release(); return initial; }
      if (initial.revision !== expectedRevision) throw new Error("PROJECT_UNDO_CHANGED");
      if (initial.status === "finished") { release(); return initial; }
      const record = loaded.record, receipt = record.receipt!;
      record.pending = { type: "restore", relative: null }; this.next(record);
      began = true; loaded.revision = this.save(location, record);
      for (const file of receipt.files) {
        if (file.status === "restored") continue;
        if (initial.files.find(entry => entry.relative === file.relative)?.status === "conflict") {
          file.status = "conflict"; this.next(record); loaded.revision = this.save(location, record); continue;
        }
        record.pending = { type: "restore", relative: file.relative }; this.next(record); loaded.revision = this.save(location, record);
        const outcome = await this.guard.apply(location.root, file.relative, file.after,
          file.content === null ? null : textBytes(file.content), undefined, receipt.rootIdentity, receipt.writeScope ?? undefined);
        if (receipt.writeScope && outcome.status !== "applied" && outcome.mayHaveChanged === false &&
          ["GUARD_ROOT_CHANGED", "GUARD_SCOPE_CHANGED", "GUARD_SCOPE_MISSING"].includes(outcome.code ?? "")) {
          // The held native chain proved that this file was not touched. Keep
          // all earlier per-file results, stop the batch, and permit a later
          // explicit preview when the original parent and scope return.
          record.pending = null; this.next(record); loaded.revision = this.save(location, record);
          release(); return this.interrupted(project, loaded);
        }
        if (outcome.status !== "applied" && !noWrite(outcome)) {
          this.retainedLocks.set(location.hash, lock);
          return this.interrupted(project, loaded);
        }
        file.status = outcome.status === "applied" ? "restored" : outcome.status;
        record.pending = { type: "restore", relative: null }; this.next(record); loaded.revision = this.save(location, record);
      }
      record.pending = null; this.next(record); loaded.revision = this.save(location, record);
      release();
      const files: UndoFile[] = receipt.files.map(file => ({ relative: file.relative, action: action(file), status: file.status }));
      // Report the exact persisted results of THIS operation. Only a later
      // explicit preview may reclassify a refused/conflicting file as eligible.
      return { projectId: project.id, status: "finished", revision: previewRevision(loaded.revision, receipt.rootIdentity, files, receipt.writeScope), files };
    } catch (error) {
      if (!began) { release(); throw error; }
      // A native write or persistence result may be unknown. Keep both the real
      // project lock and the durable pending operation; never retry automatically.
      this.retainedLocks.set(location.hash, lock);
      return this.interrupted(project, loaded);
    }
  }
}
