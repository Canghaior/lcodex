import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { BudgetLedger, type BudgetScope, type DevelopmentStart } from "../../../validation/budget.js";
import { prepareReviewWorkspace, restoreReviewWorkspace, recoverUnsealedReview, reviewFiles, type Review, type ReviewApplyHooks, type ReviewHunkSelection } from "../../../validation/review-workspace.js";
import type { ProjectUndo } from "../storage/project-undo.js";
import type { WorkspaceChoices } from "../storage/workspace-choices.js";
import { checkInputs, revisionOf, WorkEvidence } from "./work-evidence.js";
import { sourceEntries } from "./project-index.js";
import { recallApplied, rememberApplied, goalAudit, planSteps, priorGoalEvidence, taskPlan } from "./task-plan.js";
import { executeMedia, type prepareMedia } from "../media/request.js";
import { draftRegions, MEDIA_LABEL } from "../../shared/media.js";
import { DIFFERENCE_INSTRUCTION } from "../../shared/screenshot-diff.js";
import { contentHash, WindowsFileGuard } from "../../../validation/windows-file-guard.js";
import { isObject } from "../../../validation/rpc.js";
import { assertNoKnownSecrets } from "../../../validation/outbound-data.js";
import type { BudgetInfo, Chat, Project } from "../../shared/contracts.js";
import type { AppStore } from "../storage/store.js";
import type { Credentials } from "../storage/credentials.js";
import { confirmedSessionExit, executeSession, safeCode, type EngineOptions } from "./session.js";
import { sendBoundedModel } from "../../../validation/deepseek-request.js";
import { historicalPro, providerProfile, type ProviderId } from "../../shared/providers.js";
import { privatePath, readPrivate, writePrivate } from "../../../validation/private-files.js";
import { verifyCompletedHistory } from "./history.js";
import { finishChatDeletion, performChatDeletion, prepareChatDeletion } from "../storage/deletion.js";
import { abandonStoppedIsolatedWorkspace, assertNeverApplied } from "../../../validation/abandon-isolated.js";
import type { Pricing } from "../storage/pricing.js";
import { recoverBudgetLock } from "../storage/budget-recovery.js";
import { assertProjectDataSeparation, hasCompetingProjectWrite } from "../projects/projects.js";
import { assertWorkspaceExecutionSupported, parseProjectWorkspaces } from "../projects/workspaces.js";
import { abandonUnstartedTask, deleteRecoveryReport, reconcileTaskRecords, saveRecoveryReport } from "./recovery.js";
import { createTaskBudgetContext, readTaskBudgetContext, TASK_LIMITS_FILE, type TaskBudgetBinding } from "./task-budget-context.js";
import { PROFILES, TASK_START_MICROS, type ExecutionProfile } from "../../shared/execution.js";
import { TASK_LIMITS, TaskLimits } from "../../../validation/task-limits.js";
import { projectType } from "../projects/language.js";
import { executeHistoryCompaction, type CompactedHistory } from "./compact-history.js";
import { captureRollout } from "./compaction-evidence.js";
import { readOwnedEngineExit } from "../../../validation/owned-engine.js";
import { assertRegisteredTaskOwnerEnded, promoteContinuationTail, readContinuationTail, readCurrentTaskOutcome, registerContinuationOwner } from "./continuation-tail.js";
import { assertTaskConfig, captureTaskConfig, createTaskConfig, taskVerificationCommand, verifyTaskConfigRecord, type TaskConfigSnapshot } from "./task-config.js";
import { assertWorkspaceTaskBaseline } from "./workspace-task-evidence.js";

type Workspace = Awaited<ReturnType<typeof prepareReviewWorkspace>>;
type ReviewEntry = { task: Workspace; review: Review; applying: boolean; verifyEvidence: (() => void) | undefined };
type Options = { provider?: ProviderId; engine: string; shell: string; node: string; root: string; ledgerFile: string; budgetScope: BudgetScope; pricing: Pricing; guard: WindowsFileGuard; credentials: Credentials; store: AppStore; notify: () => void; scriptDirectory?: string; undo?: ProjectUndo; workspaceChoices?: WorkspaceChoices; developmentOutputCap?: 1536; developmentStart?: DevelopmentStart; reserveFollowup?:true };
type TaskControl = { suitePassed?: boolean; cleanExit?: boolean; priorGoals?:unknown; extra?: string; work?: boolean; checkText?: (text: string) => void; pauseRequested: boolean; continuing: boolean; verifyConfig?: () => void; ready?: { deadline: number; proceed: () => void } };
const compactionOwnerFile = "history-compaction-owner.json";
const compactionOwnerPath = /^turns\/[a-f0-9-]{36}\/compactions\/[a-f0-9-]{36}\/owner-[a-f0-9-]{36}$/;

function requireWorkspaceEvidence(matches: () => boolean): void {
  try { if (matches()) return; } catch { /* Missing or unreadable evidence requires reconciliation. */ }
  throw new Error("TASK_CONFIG_RECONCILE_REQUIRED");
}

function assertCompactionOwnersEnded(chatRoot: string) {
  try { lstatSync(path.join(chatRoot, compactionOwnerFile)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("COMPACTION_OWNER_UNKNOWN");
  }
  try {
    const owner: unknown = JSON.parse(readPrivate(chatRoot, compactionOwnerFile, 1024));
    if (isObject(owner) && owner.version === 1 && typeof owner.control === "string" && compactionOwnerPath.test(owner.control) &&
      readOwnedEngineExit(path.join(chatRoot, owner.control))?.processesEnded === true) return;
  } catch { /* Missing or conflicting certificates cannot authorize another operation. */ }
  throw new Error("COMPACTION_OWNER_UNKNOWN");
}

export class Tasks {
  private preview: {chatId:string;text:string}|undefined;
  liveText(id:string|null) { return this.preview?.chatId===id ? this.preview?.text : undefined; }
  private active: { chatId: string; abort: AbortController; done: Promise<void>; compaction?: true; control?: TaskControl } | undefined;
  private reviews = new Map<string, ReviewEntry>();
  private unapplied = new Map<string, Workspace>();
  private ledger: BudgetLedger | undefined;
  private connectionAbort: AbortController | undefined;
  private mediaChat: string | undefined;
  private reconciling = false;
  private lastBudget: BudgetInfo;
  budgetError: string | null = null;
  private readonly profile;
  constructor(private readonly options: Options) {
    this.profile = providerProfile(options.provider);
    if (options.developmentOutputCap !== undefined && (options.developmentOutputCap !== 1536 ||
      options.budgetScope !== "development" || this.profile.provider !== "deepseek")) throw Error("API_REQUEST_BOUNDS_REQUIRED");
    this.lastBudget = { currency: this.profile.currency, committed: 0, unknown: 0, estimated: 0, limit: 10, perTask: 1, pending: 0, pendingCost: 0, revision: "", configured: false, scope: options.budgetScope, error: null };
    this.refreshBudget();
  }
  private openLedger() {
    const ledger=new BudgetLedger(this.options.ledgerFile, this.options.budgetScope, this.profile.currency);
    try {
      if(this.options.developmentStart){
        const hold=this.options.reserveFollowup;
        ledger.restrictExperiment(this.options.developmentStart,hold?2:0,hold?300000:0);
      }
      return ledger;
    } catch(error){ ledger.close(); throw error; }
  }
  private openForRequest(minimumMicros = TASK_START_MICROS) {
    const ledger = this.openLedger();
    try {
      const info = ledger.summary();
      if (info.pending) throw new Error("BUDGET_PENDING_RECONCILIATION");
      if (info.overrun) throw new Error("BUDGET_ESTIMATE_OVERRUN");
      if (!ledger.amountUncapped() && info.committedMicros + minimumMicros > ledger.limits().totalMicros) throw new Error("BUDGET_TOTAL_LIMIT");
      return ledger;
    } catch (error) { this.recordBudget(ledger); ledger.close(); throw error; }
  }
  private refreshBudget() { try { const ledger = this.openLedger(); try { this.recordBudget(ledger); this.budgetError = null; } finally { ledger.close(); } } catch (error) { this.budgetError = safeCode(error, "BUDGET_UNAVAILABLE"); } }
  private recordBudget(ledger: BudgetLedger) {
    const info = ledger.summary(), limits = ledger.limits(), pending = ledger.pendingRequests();
    this.lastBudget = { currency: this.profile.currency, committed: info.committedMicros / 1_000_000, unknown: info.unknownMicros / 1_000_000, estimated: info.estimatedMicros / 1_000_000,
      limit: limits.totalMicros / 1_000_000, perTask: limits.trialMicros / 1_000_000, ...(ledger.amountUncapped() ? { amountUncapped: true } : {}),
      pending: pending.length, pendingCost: pending.reduce((sum, request) => sum + request.maxMicros, 0) / 1_000_000,
      revision: contentHash(JSON.stringify(pending)), configured: true, scope: this.options.budgetScope, error: null };
  }
  budget() { if (this.ledger) this.recordBudget(this.ledger); return { ...this.lastBudget, error: this.budgetError }; }
  configureBudget(totalMicros: number, trialMicros: number) {
    if (this.busy()) throw new Error("TASK_ALREADY_RUNNING");
    if (this.options.budgetScope !== "personal") throw new Error("BUDGET_CONFIGURATION_REFUSED");
    const limits = { totalMicros, trialMicros, requestsPerTrial: 8 };
    if (!existsSync(this.options.ledgerFile)) BudgetLedger.initialize(this.options.ledgerFile, limits, "personal", this.profile.currency);
    else { const ledger = this.openLedger(); try { ledger.configure(limits); } finally { ledger.close(); } }
    this.refreshBudget(); this.options.notify();
  }
  disableBudgetAmountCap() {
    if (this.busy()) throw new Error("TASK_ALREADY_RUNNING");
    if (this.options.budgetScope !== "personal") throw new Error("BUDGET_CONFIGURATION_REFUSED");
    if (!existsSync(this.options.ledgerFile)) {
      BudgetLedger.initialize(this.options.ledgerFile, { totalMicros: 10_000_000, trialMicros: 1_000_000, requestsPerTrial: 8 }, "personal", this.profile.currency);
    }
    const ledger = this.openLedger();
    try { ledger.disableAmountCap(this.profile.currency); } finally { ledger.close(); }
    this.refreshBudget(); this.options.notify();
  }
  accountUnknown(revision: string) {
    if (this.busy()) throw new Error("TASK_ALREADY_RUNNING");
    const ledger = this.openLedger();
    try {
      const pending = ledger.pendingRequests();
      if (!pending.length || contentHash(JSON.stringify(pending)) !== revision) throw new Error("BUDGET_RECONCILIATION_CHANGED");
      for (const request of pending) ledger.accountUnknown(request.id);
      this.recordBudget(ledger); this.budgetError = null;
    } finally { ledger.close(); this.options.notify(); }
  }
  async recoverBudget() {
    if (this.busy()) throw new Error("TASK_ALREADY_RUNNING");
    this.reconciling = true;
    try { await recoverBudgetLock(this.options.ledgerFile, this.options.guard); this.refreshBudget(); this.options.notify(); }
    finally { this.reconciling = false; }
  }
  busy() { return !!this.active || !!this.connectionAbort || this.reconciling || [...this.reviews.values()].some(review => review.applying); }
  stopMedia(id: string) {
    if (id !== this.mediaChat || !this.connectionAbort) throw Error("TASK_NOT_RUNNING");
    this.connectionAbort.abort();
  }
  async runMedia(chat: Chat, run: ReturnType<typeof prepareMedia> & {measurements?: string}, save: (id: string, png: Buffer) => string) {
    if (this.busy()) throw Error("TASK_ALREADY_RUNNING");
    if (this.profile.provider !== run.provider || (chat.provider ?? "deepseek") !== run.provider || this.options.store.activeChatId !== chat.id)
      throw Error("MEDIA_PROVIDER_INVALID");
    this.checkProfile(chat);
    this.options.pricing.requireCurrent();
    const controller = new AbortController();
    this.connectionAbort = controller;
    this.mediaChat = chat.id;
    try {
      this.options.notify();
      const key = await this.options.credentials.read();
      if (controller.signal.aborted || this.options.store.activeChatId !== chat.id) throw Error("TASK_USER_STOP");
      this.ledger = this.openForRequest(run.reserve);
      const result = await executeMedia(run, this.ledger, key, controller.signal);
      const id = randomUUID();
      const digest = result.png ? save(id, result.png) : undefined;
      if (!chat.messages.length) chat.title = run.prompt.trim().replace(/\s+/g, " ").slice(0, 28);
      chat.messages.push({ id: randomUUID(), role: "user", text: MEDIA_LABEL[run.mode] + " · " + run.prompt },
        { id, role: "assistant", text: result.text, media: { mode: run.mode, micros: result.micros,
          ...(run.measurements ? {measurements:run.measurements} : {}), ...(digest ? { digest } : {}) } });
      this.options.store.save();
      return id;
    } finally {
      this.mediaChat = undefined;
      this.connectionAbort = undefined;
      const ledger = this.ledger;
      this.ledger = undefined;
      if (ledger) { try { this.recordBudget(ledger); } finally { ledger.close(); } }
      this.options.notify();
    }
  }
  async checkConnection() {
    if (this.busy()) throw new Error("TASK_ALREADY_RUNNING");
    this.options.pricing.requireCurrent();
    this.connectionAbort = new AbortController();
    let key = "";
    try {
      key = await this.options.credentials.read();
      this.ledger = this.openForRequest();
      const result = await sendBoundedModel(this.ledger, `connect-${randomUUID()}`, key, { model: this.profile.id, ...(this.profile.provider === "openai" ? { service_tier: "default", prompt_cache_options: { mode: "explicit" }, include: ["reasoning.encrypted_content"] } : {}), stream: true, store: false,
        input: [{ role: "user", content: [{ type: "input_text", text: "Reply with CONNECTION_OK." }] }], tools: [], tool_choice: "none", max_output_tokens: this.profile.maxOutputTokens, reasoning: { effort: this.profile.provider==='deepseek'?'none':this.profile.effort } }, fetch, this.connectionAbort.signal, 16_384, this.profile.provider);
      if (result.response.status !== "completed") throw new Error("API_CONNECTION_INCOMPLETE");
      this.budgetError = null;
    } finally {
      if (this.ledger) { this.recordBudget(this.ledger); this.ledger.close(); this.ledger = undefined; }
      key = ""; this.connectionAbort = undefined; this.options.notify();
    }
  }
  private publish(save = true) { if (save) this.options.store.save(); this.options.notify(); }
  private checkProfile(chat: Chat, localReview=false) {
    const model=localReview && historicalPro(chat.provider,chat.model) ? chat.model! : this.profile.id;
    if ((chat.provider ?? "deepseek") !== this.profile.provider || (chat.model ?? providerProfile("deepseek").id) !== model) throw new Error("CHAT_MODEL_MISMATCH");
    for (const file of ["task.json", "outcome.json"]) {
      const relative = "tasks/" + chat.id + "/" + file;
      if (!existsSync(path.join(this.options.root, relative))) continue;
      const saved = JSON.parse(readPrivate(this.options.root, relative));
      if ((saved.provider ?? "deepseek") !== this.profile.provider || (saved.model ?? providerProfile("deepseek").id) !== model) throw new Error("CHAT_MODEL_MISMATCH");
    }
  }
  compactionNeedsCheck(chatId: string) {
    if (this.active?.chatId === chatId) return false;
    try { assertCompactionOwnersEnded(path.join(this.options.root, "tasks", chatId)); return false; }
    catch { return true; }
  }
  pauseState(chatId: string): "available" | "requested" | undefined {
    const active = this.active;
    if (active?.chatId !== chatId || !active.control || active.control.continuing || active.control.ready || active.abort.signal.aborted) return undefined;
    return active.control.pauseRequested ? "requested" : "available";
  }
  requestPause(chat: Chat) {
    const control = this.active?.control;
    if (!control || !this.pauseState(chat.id) || !["running", "waiting"].includes(chat.execution)) throw new Error("TASK_PAUSE_UNAVAILABLE");
    control.pauseRequested = true; this.publish(false);
  }
  continueSummary(chat: Chat, work = false, extra = "") {
    const active = this.active;
    const control = active?.chatId === chat.id ? active.control : undefined;
    if (control?.continuing) throw new Error("TASK_ALREADY_RUNNING");
    const ready = control?.ready;
    if (!control || !ready || chat.execution !== "paused" || active?.abort.signal.aborted) throw new Error("TASK_PAUSE_UNAVAILABLE");
    if (Date.now() >= ready.deadline) throw new Error("TASK_PAUSE_EXPIRED");
    if (!control.verifyConfig) throw new Error("TASK_CONFIG_RECONCILE_REQUIRED");
    control.verifyConfig();
    const originalPlan = chat.stats?.plan;
    const amendment = work && extra;
    if (amendment) {
      if (!control.checkText) throw new Error("TASK_PAUSE_UNAVAILABLE");
      control.checkText(amendment);
      // Save the user's correction in the same chat record as the decision.
      // A crash during the subsequent workspace check must not revive a
      // canceled goal or lose the input already acknowledged to the UI.
      chat.messages.push({ id: randomUUID(), role: "user", text: amendment });
      if (originalPlan && chat.stats) {
        chat.stats.plan = { ...originalPlan, revised: true };
        delete chat.stats.plan.projectRecall;
        delete chat.stats.plan.next;
        delete chat.stats.plan.repair;
        delete chat.stats.plan.results;
      }
    }
    chat.execution = "running";
    try { this.options.store.save(); }
    catch (error) {
      chat.execution = "paused";
      if (amendment) {
        chat.messages.pop();
        if (originalPlan && chat.stats) chat.stats.plan = originalPlan;
      }
      throw error;
    }
    control.work = work;
    control.extra = extra;
    delete control.ready;
    control.continuing = true;
    ready.proceed();
    this.options.notify();
  }
  private async waitForContinuation(chat: Chat, control: TaskControl, signal: AbortSignal, deadline: number) {
    let timer: NodeJS.Timeout | undefined, cancel: () => void = () => {};
    const decision = new Promise<boolean>(resolve => {
      cancel = () => resolve(false);
      control.ready = { deadline, proceed: () => resolve(true) };
      if (signal.aborted) cancel(); else signal.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(cancel, Math.max(0, deadline - Date.now()));
    });
    try {
      if (signal.aborted || Date.now() >= deadline) return false;
      chat.execution = "paused"; chat.error = null; this.publish();
      return await decision && !signal.aborted && Date.now() < deadline;
    } finally { clearTimeout(timer); signal.removeEventListener("abort", cancel); delete control.ready; }
  }

  private verifiedCompaction(chatRoot: string, previous: { threadId: string; turnId: string }) {
    const file = "history-compaction.json";
    if (!existsSync(path.join(chatRoot, file))) return undefined;
    const saved: unknown = JSON.parse(readPrivate(chatRoot, file, 8192));
    if (!isObject(saved) || saved.version !== 1 || typeof saved.sourceThreadId !== "string" || typeof saved.sourceTurnId !== "string") throw new Error("COMPACTION_HISTORY_MISMATCH");
    if (saved.sourceThreadId !== previous.threadId || saved.sourceTurnId !== previous.turnId) return undefined;
    const { proof, threadId, turnId } = saved;
    if (!isObject(proof) || typeof threadId !== "string" || threadId === previous.threadId || typeof turnId !== "string" ||
      proof.sourceThreadId !== previous.threadId || proof.forkThreadId !== threadId || proof.compactTurnId !== turnId ||
      typeof proof.sourceRelativePath !== "string" || typeof proof.forkRelativePath !== "string" ||
      typeof proof.sourceSha256 !== "string" || typeof proof.forkSha256 !== "string") throw new Error("COMPACTION_HISTORY_MISMATCH");
    const home = path.join(chatRoot, "home");
    const source = captureRollout(home, path.join(home, proof.sourceRelativePath), previous.threadId);
    const fork = captureRollout(home, path.join(home, proof.forkRelativePath), threadId);
    if (source.sha256 !== proof.sourceSha256 || fork.sha256 !== proof.forkSha256) throw new Error("COMPACTION_HISTORY_MISMATCH");
    return { threadId, turnId, compacted:true as const };
  }

  async compactHistory(chat: Chat, project: Project) {
    this.checkProfile(chat);
    assertProjectDataSeparation(project.path, this.options.root);
    if (this.busy()) throw new Error("TASK_ALREADY_RUNNING");
    if (chat.execution !== "ended" || this.reviews.has(chat.id) || chat.changes.some(change => ["pending", "needs-reconcile"].includes(change.status))) throw new Error("COMPACTION_UNAVAILABLE");
    const priceConfirmedOn = this.options.pricing.requireCurrent();
    const chatRoot = path.join(this.options.root, "tasks", chat.id);
    assertCompactionOwnersEnded(chatRoot);
    const originalOutcome = readPrivate(chatRoot, "outcome.json", 8192);
    const previous = readCurrentTaskOutcome(chatRoot, originalOutcome);
    const task: unknown = JSON.parse(readPrivate(chatRoot, "task.json", 8192));
    if (!isObject(previous) || previous.status !== "completed" || !confirmedSessionExit(previous) || typeof previous.threadId !== "string" || typeof previous.turnId !== "string" ||
      !isObject(task) || task.version !== 2 || task.chatId !== chat.id || task.projectId !== project.id || typeof task.runRoot !== "string" || typeof task.taskDirectory !== "string" ||
      path.dirname(path.resolve(task.runRoot)).toLowerCase() !== path.join(chatRoot, "turns").toLowerCase() ||
      path.dirname(path.resolve(task.taskDirectory)).toLowerCase() !== path.join(this.options.root, "reviews").toLowerCase()) throw new Error("COMPACTION_UNAVAILABLE");
    const source = { threadId: previous.threadId, turnId: previous.turnId };
    if (this.verifiedCompaction(chatRoot, source)) throw new Error("COMPACTION_ALREADY_DONE");
    if (readPrivate(task.runRoot, "outcome.json", 8192) !== originalOutcome) throw new Error("COMPACTION_HISTORY_MISMATCH");
    const baseline: unknown = JSON.parse(readPrivate(task.taskDirectory, "private/baseline.json", 32 * 1024 * 1024));
    if (!isObject(baseline) || baseline.taskId !== path.basename(task.taskDirectory) || typeof baseline.projectId !== "string") throw new Error("COMPACTION_UNAVAILABLE");
    const runRoot = task.runRoot;
    const entry = { chatId: chat.id, abort: new AbortController(), done: Promise.resolve(), compaction: true as const };
    this.active = entry;
    entry.done = (async () => {
      let limits: TaskLimits | undefined;
      let result: CompactedHistory;
      try {
        const key = await this.options.credentials.read();
        if (entry.abort.signal.aborted) throw new Error("TASK_USER_STOP");
        this.ledger = this.openForRequest();
        const binding: TaskBudgetBinding = { taskId: path.basename(String(task.taskDirectory)), chatId: chat.id, projectId: project.id, projectLockId: String(baseline.projectId),
          provider: this.profile.provider, model: this.profile.id, currency: this.profile.currency, ledgerIdentity: this.ledger.identity() };
        const policy = verifyTaskConfigRecord(runRoot, task, previous)?.snapshot.limits ?? TASK_LIMITS;
        const budget = readTaskBudgetContext(runRoot, binding, policy);
        try { limits = new TaskLimits(privatePath(runRoot, TASK_LIMITS_FILE), Date.now, budget.trialId, policy); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("COMPACTION_TASK_LOCKED"); throw error; }
        if (limits.window().deadline !== budget.deadline) throw new Error("TASK_BUDGET_CONTEXT_INVALID");
        limits.check();
        const root = path.join(runRoot, "compactions", randomUUID()); mkdirSync(root, { recursive: true });
        writePrivate(root, "compaction-intent.json", JSON.stringify({ version: 1, taskId: budget.taskId, runId: budget.runId,
          trialId: budget.trialId, deadline: budget.deadline, sourceThreadId: source.threadId, sourceTurnId: source.turnId }));
        // Each owner is registered before launch. The prior owner must have
        // closed before the read-only verifier can replace this pointer.
        const beforeLaunch = (controlDirectory: string) => {
          assertCompactionOwnersEnded(chatRoot);
          const control = path.relative(chatRoot, controlDirectory).split(path.sep).join("/");
          if (!compactionOwnerPath.test(control)) throw new Error("COMPACTION_OWNER_UNKNOWN");
          writePrivate(chatRoot, compactionOwnerFile, JSON.stringify({ version: 1, control }));
        };
        result = await executeHistoryCompaction({ ...this.options, root, historyHome: path.join(chatRoot, "home"), sourceThreadId: source.threadId, sourceTurnId: source.turnId,
          sourceWorkspace: path.join(String(task.taskDirectory), "workspace"),
          provider: this.profile.provider, key, ledger: this.ledger, signal: entry.abort.signal, priceConfirmedOn, trialId: budget.trialId, limits, beforeLaunch });
      } finally {
        try { limits?.close(); }
        finally {
          const ledger = this.ledger; this.ledger = undefined;
          if (ledger) { try { this.recordBudget(ledger); } finally { ledger.close(); } }
        }
      }
      // The bookmark is the single durable commit point. An ownership or
      // ledger-close failure cannot publish it, and UI state is derived on load.
      if (entry.abort.signal.aborted) throw new Error("TASK_USER_STOP");
      assertCompactionOwnersEnded(chatRoot);
      if (readPrivate(chatRoot, "outcome.json", 8192) !== originalOutcome) throw new Error("COMPACTION_HISTORY_MISMATCH");
      writePrivate(chatRoot, "history-compaction.json", JSON.stringify({ version: 1, sourceThreadId: source.threadId, sourceTurnId: source.turnId, ...result }));
      chat.historyCompacted = true;
    })().finally(() => { this.active = undefined; this.publish(false); });
    this.publish(false);
    await entry.done;
  }

  private assertNoCompetingWrite(project: Project, ownChatId: string, operation: "start" | "review" = "start") {
    const { store, root } = this.options;
    if (hasCompetingProjectWrite(path.join(root, "reviews"), project, store.projects, store.chats, ownChatId, operation)) throw new Error("PROJECT_LOCK_BUSY_RECONCILE_REQUIRED");
  }

  async start(chat: Chat, project: Project, prompt: string, expectedSelectionRevision?: string, profile?: ExecutionProfile, autoApply = false) {
    this.checkProfile(chat);
    assertProjectDataSeparation(project.path, this.options.root);
    assertCompactionOwnersEnded(path.join(this.options.root, "tasks", chat.id));
    if (this.busy()) throw new Error("TASK_ALREADY_RUNNING");
    this.options.pricing.requireCurrent();
    const canStart = () => ["idle", "ended"].includes(chat.execution) && !chat.changes.some(change => change.status === "pending" || change.status === "needs-reconcile") && !this.reviews.has(chat.id);
    if (!canStart()) throw new Error("TASK_REVIEW_OR_RECONCILE_REQUIRED");
    this.assertNoCompetingWrite(project, chat.id);
    if (expectedSelectionRevision !== undefined && chat.mode !== "write") throw new Error("WORKSPACE_EXECUTION_UNSUPPORTED");
    const selected = chat.mode === "write" ? this.options.workspaceChoices?.read(project) : undefined;
    if (expectedSelectionRevision !== undefined && (!selected?.choice || selected.revision !== expectedSelectionRevision)) throw new Error("WORKSPACE_SELECTION_CHANGED");
    const config = captureTaskConfig(project, chat.mode, this.options.store.verificationSettings(project), selected?.choice ?? undefined, expectedSelectionRevision, profile ? PROFILES[profile] : TASK_LIMITS);
    const key = await this.options.credentials.read();
    // The async credential lookup must not let two concurrent UI requests start.
    if (this.busy() || !canStart()) throw new Error("TASK_ALREADY_RUNNING");
    this.assertNoCompetingWrite(project, chat.id);
    if (expectedSelectionRevision !== undefined && (chat.mode !== "write" ||
      this.options.workspaceChoices?.read(project).revision !== expectedSelectionRevision)) throw new Error("WORKSPACE_SELECTION_CHANGED");
    assertNoKnownSecrets(prompt, [key]);
    assertNoKnownSecrets(config.verification.command, [key]);
    if (config.version === 3) assertNoKnownSecrets(taskVerificationCommand(config), [key]);
    let resume: { threadId: string; turnId: string; compacted?: true } | undefined;
    if (chat.execution === "ended") {
      const previous = readCurrentTaskOutcome(path.join(this.options.root, "tasks", chat.id));
      if (previous.status !== "completed" || !confirmedSessionExit(previous) || typeof previous.threadId !== "string" || typeof previous.turnId !== "string") throw new Error("ENGINE_HISTORY_MISMATCH");
      const source = { threadId: previous.threadId, turnId: previous.turnId };
      resume = this.verifiedCompaction(path.join(this.options.root, "tasks", chat.id), source) ?? source;
    }
    this.ledger = this.openForRequest(); this.budgetError = null;
    const abort = new AbortController();
    const priorGoals=priorGoalEvidence(chat);
    chat.stats = { started: Date.now(), toolOffset: chat.tools.length, messageOffset: chat.messages.length,
      requestCap: config.limits.requests, toolCap: config.limits.tools, used: 0, available: null };
    chat.messages.push({ id: randomUUID(), role: "user", text: prompt });
    if (!resume) chat.title = prompt.trim().replace(/\s+/g, " ").slice(0, 28);
    chat.execution = "running"; chat.error = null; chat.verification = "unverified"; chat.changes = []; chat.reviewId = null;
    delete chat.baselineExit; delete chat.verificationCommand; delete chat.requestContext; delete chat.historyCompacted; delete chat.historyCompactionDeadline;
    const control: TaskControl = { priorGoals, pauseRequested: false, continuing: false, checkText: text => assertNoKnownSecrets(text, [key]) };
    const entry = { chatId: chat.id, abort, done: Promise.resolve(), control };
    this.active = entry;
    try {
      this.publish();
      entry.done = this.run(chat, config, prompt, key, abort, control, resume).then(async () => {
        if (autoApply && config.mode === "write" && chat.execution === "ended" && chat.reviewId && !abort.signal.aborted) {
          await this.options.store.hold(chat.id, () => this.applyFinishedTurn(chat, project, config, control, abort.signal));
        }
      }).finally(() => { this.active = undefined; this.publish(); });
    }
    catch (error) { this.active = undefined; this.ledger.close(); this.ledger = undefined; throw error; }
    // Errors are rendered as state; never leave a rejected detached promise.
    void entry.done.catch(() => { chat.execution = "reconcile"; chat.error = "STORAGE_RECONCILE_REQUIRED"; this.options.notify(); });
  }
  private async run(chat: Chat, config: TaskConfigSnapshot, prompt: string, key: string, abort: AbortController, control: TaskControl, resume?: { threadId: string; turnId: string; compacted?: true }) {
    let task: Workspace | undefined;
    let processKnownEnded = true;
    let finalExecution: Chat["execution"] = "failed";
    let pausedSource: { outcome: Record<string, unknown>; identity: Record<string, unknown> } | undefined;
    let configSha256: string | undefined, continuationRoot: string | undefined;
    const plannedCommands = new Map<string, string>();
    const chatRoot = path.join(this.options.root, "tasks", chat.id), root = path.join(chatRoot, "turns", randomUUID()), state = path.join(this.options.root, "reviews");
    const testCommand = taskVerificationCommand(config);
    const sanitize = (text: string) => text.replaceAll(key, "[已隐藏凭据]").slice(0, 65_536);
    try {
      mkdirSync(root, { recursive: true }); mkdirSync(state, { recursive: true });
      writePrivate(chatRoot, "attempt.json", JSON.stringify({ version: 1, chatId: chat.id, projectId: config.projectId, runRoot: root, phase: "preparing" }));
      const configEvidence = createTaskConfig(root, config);
      configSha256 = configEvidence.sha256;
      control.verifyConfig = () => assertTaskConfig(root, configEvidence);
      task = await prepareReviewWorkspace(config.projectRoot, state, this.options.guard, config.workspaceChoice?.scope.relative,
        config.version === 3 ? "omit" : "copy");
      const prepared = task;
      const taskRecord = { version: 2, provider: this.profile.provider, model: this.profile.id, chatId: chat.id, projectId: config.projectId, taskDirectory: task.taskDirectory, runRoot: root, previousTurnId: resume?.turnId ?? null, mode: config.mode, state: "prepared", taskConfigSha256: configEvidence.sha256 };
      const eligible = config.mode === "write" && this.profile.provider === "deepseek" && config.limits.requests !== TASK_LIMITS.requests;
      const previous = eligible && resume ? JSON.parse(readPrivate(chatRoot, "task.json")) : undefined;
      const scope = prepared.originalRootIdentity && JSON.stringify([prepared.originalRootIdentity, prepared.writeScope ?? null]);
      const plan = eligible && scope ? taskPlan(chat, scope, previous?.plan) : undefined;
      const effectivePrompt = plan?.prompt ?? prompt;
      const route = plan && planSteps(plan.goals,testCommand);
      if (plan && route) {
        assertNoKnownSecrets(effectivePrompt, [key]);
        if (chat.stats) chat.stats.plan = { ...plan.view, steps:route.steps, phase: testCommand ? "baseline" : "inspect" };
      }
      const recordedTask = plan ? { ...taskRecord, plan:plan.pointer } : taskRecord;
      const taskRecordBytes = JSON.stringify(recordedTask);
      writePrivate(root, "task.json", taskRecordBytes); writePrivate(chatRoot, "task.json", taskRecordBytes);
      const capturedBytes = readPrivate(task.taskDirectory, "private/baseline.json", 24 * 1024 * 1024);
      const captured = JSON.parse(capturedBytes);
      if (config.workspaceChoice) {
        const choice = config.workspaceChoice, scope = task.writeScope, report = parseProjectWorkspaces(captured);
        if (!scope || task.originalRootIdentity !== choice.rootIdentity || scope.identity !== choice.scope.identity ||
          scope.relative !== choice.scope.relative || report.status !== "available" || report.sourceRevision !== choice.sourceRevision ||
          !report.packages.some(item => item.relative === choice.scope.relative && item.name === choice.name)) throw new Error("WORKSPACE_SELECTION_SOURCE_CHANGED");
      }
      const baselineDigest = config.version === 3 ? contentHash(capturedBytes) : undefined;
      const verifyWorkspaceEvidence = baselineDigest ? () => requireWorkspaceEvidence(() =>
        readPrivate(root, "task.json") === taskRecordBytes && readPrivate(chatRoot, "task.json") === taskRecordBytes &&
        assertWorkspaceTaskBaseline(chatRoot, recordedTask, configEvidence)?.sha256 === baselineDigest) : undefined;
      if (config.version === 3) {
        assertWorkspaceExecutionSupported(captured, config.workspaceChoice.scope.relative);
        verifyWorkspaceEvidence?.();
        if (verifyWorkspaceEvidence) control.verifyConfig = verifyWorkspaceEvidence;
      } else if (config.mode === "write") {
        const manifest = captured.files.find((file: { relative: string }) => file.relative === "package.json");
        const metadata: unknown = manifest ? JSON.parse(Buffer.from(manifest.base64, "base64").toString("utf8")) : undefined;
        if (manifest ? !isObject(metadata) || Object.hasOwn(metadata, "workspaces") :
          projectType(captured.files.map((file: { relative: string }) => file.relative)) === "unsupported") throw new Error("PROJECT_SCOPE_UNSUPPORTED");
      }
      if (abort.signal.aborted) throw new Error("TASK_USER_STOP");
      const budgetBinding: TaskBudgetBinding = {
        taskId: path.basename(task.taskDirectory), chatId: chat.id, projectId: config.projectId, projectLockId: captured.projectId,
        provider: this.profile.provider, model: this.profile.id, currency: this.profile.currency, ledgerIdentity: this.ledger!.identity(),
      };
      const budget = createTaskBudgetContext(root, budgetBinding, Date.now(), config.limits);
      if (this.options.budgetScope === "personal" && config.limits.requests !== TASK_LIMITS.requests)
        this.ledger!.bindProfile(budget.trialId, config.limits.requests);
      writePrivate(root, "launch-intent.json", JSON.stringify({ version: 1, chatId: chat.id, projectId: config.projectId, taskId: path.basename(task.taskDirectory), runRoot: root }));
      const profiledDeepSeekWrite = eligible;
      const measured = profiledDeepSeekWrite ? chat.messages.find(m => m.role === "assistant" && m.media?.mode === "code" &&
        m.media.measurements && prompt.includes(m.media.measurements))?.media?.measurements : undefined;
      const regions = draftRegions(prompt, measured);
      // Local comparison drafts may rank files, but never earn regional retries.
      const rankVisual = profiledDeepSeekWrite && (measured || prompt.includes(DIFFERENCE_INSTRUCTION));
      let compareTargets = plan && goalAudit(plan.goals, captured.files, prepared.writeScope?.relative,plan.view.inherited,testCommand,
        {key:plan.pointer.hash,priorKey:plan.priorKey,checkpoint:control.priorGoals});
      const memory=plan && !plan.view.inherited && scope
        ? recallApplied(chat,this.options.store.chats,scope,prepared.writeScope?.relative,captured.files,plan.goals):undefined;
      if(memory && chat.stats?.plan)chat.stats.plan.projectRecall={matched:memory.matched,drifted:memory.drifted,
        ...(memory.related.length?{related:memory.related.length}:{}),...(memory.repaired?{repaired:true}:{})};
      const initialProgress=plan?.view.inherited && compareTargets ? compareTargets(captured.files,false):undefined;
      if(initialProgress?.continuity && chat.stats?.plan) {
        chat.stats.plan.rechecked=true;
        chat.stats.plan.results=initialProgress.results;
      }
      let progress:ReturnType<ReturnType<typeof goalAudit>>|undefined;
      const originalChecks=checkInputs(captured.files);
      const originalPaths = new Set<string>(captured.files.map((f: { relative: string }) => f.relative.toLowerCase()));
      let checksMatch=true;
      const workEvidence = new WorkEvidence(testCommand, async (verified=true, checkedNow=false) => {
        const tree = await this.options.guard.captureWorkspace(prepared.workspace, path.basename(prepared.taskDirectory));
        tree.files = reviewFiles(tree, originalPaths);
        if(!verified)checksMatch=originalChecks===checkInputs(tree.files);
        if (compareTargets) progress = compareTargets(tree.files,verified,workEvidence.baselineEvidence,checkedNow);
        return revisionOf(tree.files, prepared.rootMarker);
      }, regions, profiledDeepSeekWrite && (testCommand || this.options.budgetScope === "personal") ? revisionOf(captured.files, prepared.rootMarker) : undefined,()=>checksMatch);
      const hints=config.limits.requests!==TASK_LIMITS.requests
        ? sourceEntries(captured.files,config.version===3 ? config.workspaceChoice.scope.relative : undefined,effectivePrompt,!!rankVisual) : [];
      const execution: EngineOptions = { ...this.options, provider: this.profile.provider, priceConfirmedOn: this.options.pricing.requireCurrent(), root,
        policy: config.limits, workEvidence, budgetBinding, onRequestContext: info => { chat.requestContext = { runId: budget.runId, ...info }; this.publish(false); },
        runtimeRoot: task.taskDirectory, historyHome: path.join(chatRoot, "home"), ...(resume ? { resume } : {}), workspace: task.workspace, privateDir: path.join(task.taskDirectory, "private"), original: config.projectRoot,
        rootMarker: task.rootMarker, readOnlyAssets: task.readOnlyAssets, readOnlyDirectories: task.readOnlyDirectories,
        projectFiles: captured.files.map((file: { relative: string }) => file.relative),
        ...(this.options.developmentStart && this.options.budgetScope==="development" && profiledDeepSeekWrite?
          {developmentSummaryCap:4096 as const}:{}),
        ...(profiledDeepSeekWrite?{patchSnapshot:async()=>(await this.options.guard.captureWorkspace(prepared.workspace,path.basename(prepared.taskDirectory))).files}:{}),
        ...(rankVisual ? { visualFiles:hints } : { sourceFiles:memory?.related.length ? [...new Set([...memory.related,...hints])]:hints }),
        ...(config.version === 3 ? { writableSubdirectory: config.workspaceChoice.scope.relative } : {}),
        // Ordinary followups already carry the original user message in the
        // engine thread. Only reattach it after a verified compaction fork.
        mode: config.mode, prompt:resume?.compacted ? effectivePrompt : prompt, testCommand, key, ledger: this.ledger!, signal: abort.signal,
        ...(plan ? { goalCount:plan.goals.length, goalProgress:()=>progress?.guidance ?? "",
          priorProgress:[route?.instruction,initialProgress?.continuity,memory?.instruction].filter(Boolean).join(" "),
          allowRepairReview:plan.allowRecheck && !plan.view.inherited && !!route?.steps.some(s=>s.kind==="edit") &&
            route.steps.some(s=>s.kind==="verify"),
          reviewOmission:()=>plan.allowRecheck && progress?.reviewOmission===true } : {}),
        onProcessStarted: () => { processKnownEnded = false; },
        onIdentity: (threadId, turnId) => { const bytes = JSON.stringify({ threadId, turnId }); writeFileSync(path.join(root, "identity.json"), bytes, { flag: "wx" }); writePrivate(chatRoot, "identity.json", bytes); },
        onEvent: (method, params) => {
          if (!isObject(params)) return;
          if (method === "boundary/preview" && typeof params.text==="string") {
            if (!this.preview && !params.text) return;
            this.preview=params.text ? {chatId:chat.id,text:sanitize(params.text)} : undefined;
            this.options.notify(); return;
          }
          if (method === "boundary/confirmedTool" && chat.stats) {
            // The gate has matched the exact call and checked its terminal
            // status. Persist before handing off the next tool or model call.
            const tool=chat.tools.at(-1);
            if (!tool || tool.id!==params.id || tool.status==="running") throw Error("TASK_TOOL_EVENT_MISMATCH");
            if (chat.stats.plan) {
              chat.stats.plan.phase = workEvidence.phase;
              const agenda=chat.stats.plan;
              delete agenda.next;
              if(!agenda.revised && workEvidence.repairState.versions)agenda.repair=workEvidence.repairState;
              if (progress && workEvidence.hasPlanSnapshot){
                agenda.results=progress.results;
                if(progress.next.length)agenda.next=progress.next;
              }
              else if (!chat.stats.plan.revised && initialProgress?.continuity && ["baseline","inspect","edit"].includes(workEvidence.phase))
                chat.stats.plan.results=initialProgress.results;
              else delete chat.stats.plan.results;
            }
            chat.stats.confirmedTools=chat.tools.length-chat.stats.toolOffset;
            this.publish();
            return;
          }
          if (method === "boundary/retryLookup" && chat.stats) chat.stats.retried = true;
          if (method === "boundary/rejectedResponse" && chat.stats) {
            if (params.reason==="oversize") chat.stats.splitPatch=true;
            if (params.reason==="batch") chat.stats.replannedBatch=true;
            if (params.reason==="patch" || params.reason==="duplicate") chat.stats.replannedPatch=true;
            if (params.reason==="verification"){
              chat.stats.recheckedFailure=true;
              if(chat.stats.plan)chat.stats.plan.repair=workEvidence.repairState;
            }
            if (params.reason==="omission") chat.stats.recheckedOmission=true;
          }
          if (chat.stats && method === "boundary/outputLimit" && typeof params.tokens === "number") {
            chat.stats.outputLimit = params.tokens;
          }
          if (chat.stats && method === "boundary/recoveredTruncation") chat.stats.recoveringOutput = false;
          if (method === "boundary/retryTruncation" && chat.stats) {
            chat.stats.retryTruncation = true;
            chat.stats.recoveringOutput = true;
            chat.stats.truncationAttempts = (chat.stats.truncationAttempts ?? 0) + 1;
          }
          if (method === "boundary/checkedPatch" && chat.stats) chat.stats.checkedPatches = workEvidence.checkpoints;
          if (method === "boundary/autoCompacted" && chat.stats) chat.stats.autoCompacted = true;
          if (method === "boundary/reducedReads" && chat.stats) chat.stats.reducedReads = true;
          if (method === "boundary/usage" && chat.stats) {
            const usage = this.ledger!.trialUsage(budget.trialId);
            Object.assign(chat.stats, usage, { pressure: Number(params.pressure) });
          }
          if (method === "boundary/verifiedRead") { chat.verification = "passed"; this.publish(false); return; }
          if (method === "boundary/toolPlan" && typeof params.id === "string" && typeof params.command === "string") { plannedCommands.set(params.id, params.command); return; }
          if (["item/started", "item/completed"].includes(method) && isObject(params.item)) {
            const item = params.item;
            if (item.type === "agentMessage" && typeof item.id === "string" && typeof item.text === "string") {
              const existing = chat.messages.findLast((message,index) => index >= chat.stats!.messageOffset && message.role === "assistant" && message.id === item.id);
              if (existing) existing.text = sanitize(item.text); else chat.messages.push({ id: item.id, role: "assistant", text: sanitize(item.text) });
            }
            if (["commandExecution", "fileChange"].includes(String(item.type)) && typeof item.id === "string") {
              // Completion also invalidates an earlier check if a started event
              // was unavailable; only the exact completed verification restores it.
              chat.verification = "unverified";
              let tool = chat.tools.findLast((tool,index) => index >= chat.stats!.toolOffset && tool.id === item.id);
              if (!tool) { tool = { id: item.id, title: sanitize(plannedCommands.get(item.id) ?? (typeof item.command === "string" ? item.command : "修改文件")), status: "running", output: "", exitCode: null }; chat.tools.push(tool); }
              if (typeof item.aggregatedOutput === "string") tool.output = sanitize(item.aggregatedOutput);
              if (method === "item/completed") {
                tool.exitCode = typeof item.exitCode === "number" ? item.exitCode : null;
                tool.status = item.status === "completed" && (item.type === "fileChange" || item.exitCode === 0) ? "completed" : "failed";
                if (testCommand && plannedCommands.get(item.id) === testCommand && Number.isInteger(item.exitCode)) {
                  // Reading the project before testing must not hide the first
                  // real verification result. This is the first matching check,
                  // not proof that no earlier shell command changed files.
                  if (chat.baselineExit === undefined) chat.baselineExit = Number(item.exitCode);
                  chat.verificationCommand = testCommand;
                  chat.verification = item.exitCode === 0 ? "passed" : "failed";
                }
              }
            }
          } else if (method === "item/agentMessage/delta" && typeof params.itemId === "string" && typeof params.delta === "string") {
            let message = chat.messages.findLast((message,index) => index >= chat.stats!.messageOffset && message.role === "assistant" && message.id === params.itemId);
            if (!message) { message = { id: params.itemId, role: "assistant", text: "" }; chat.messages.push(message); }
            message.text = sanitize(message.text + params.delta);
          } else if (method === "item/commandExecution/outputDelta" && typeof params.itemId === "string" && typeof params.delta === "string") {
            const tool = chat.tools.findLast((tool,index) => index >= chat.stats!.toolOffset && tool.id === params.itemId); if (tool) tool.output = sanitize(tool.output + params.delta);
          }
          this.publish(false);
        },
      };
      let result = await executeSession({ ...execution, pauseForSummary: () => control.pauseRequested,
        beforeOwnerLaunch: directory => { assertTaskConfig(root, configEvidence); verifyWorkspaceEvidence?.(); registerContinuationOwner(root, directory); } });
      processKnownEnded = result.processesEnded;
      const outcome = { ...result, provider: this.profile.provider, model: this.profile.id, taskConfigSha256: configEvidence.sha256 };
      const bytes = JSON.stringify(outcome);
      if (result.status === "paused") pausedSource = { outcome, identity: { threadId: result.threadId, turnId: result.turnId } };
      writeFileSync(path.join(root, "outcome.json"), bytes, { flag: "wx" });
      writePrivate(chatRoot, "outcome.json", bytes);
      assertTaskConfig(root, configEvidence);
      if (pausedSource) {
        const { threadId, turnId } = result;
        const sourceTail = readContinuationTail(root, outcome, pausedSource.identity);
        if (!threadId || !turnId || !confirmedSessionExit(outcome) || !sourceTail || sourceTail.attemptRoot) {
          throw new Error("TASK_CONTINUATION_RECONCILE_REQUIRED");
        }
        const identityBytes = JSON.stringify(pausedSource.identity);
        const verifySource = () => {
          try {
            for (const [file, digest] of sourceTail.evidence) {
              if (file === "continuation-intent.json" || file === "continuation-result.json") continue;
              if (contentHash(readPrivate(root, file)) !== digest) throw new Error();
            }
            if (readPrivate(chatRoot, "identity.json") !== identityBytes || readPrivate(chatRoot, "outcome.json") !== bytes ||
                readPrivate(root, "task.json") !== taskRecordBytes || readPrivate(chatRoot, "task.json") !== taskRecordBytes ||
                existsSync(privatePath(root, "continuation-result.json"))) throw new Error();
          } catch { throw new Error("TASK_CONTINUATION_RECONCILE_REQUIRED"); }
        };
        verifySource();
        const pausedRevision = async () => {
          const tree = await this.options.guard.captureWorkspace(prepared.workspace, path.basename(prepared.taskDirectory));
          return { revision: revisionOf(tree.files, prepared.rootMarker),
            files: tree.files.map(file => file.relative).filter(name => name !== prepared.rootMarker) };
        };
        const { revision: atPause, files } = await pausedRevision();
        if (!await this.waitForContinuation(chat, control, abort.signal, budget.deadline)) {
          throw new Error(abort.signal.aborted ? "TASK_CONTINUATION_RECONCILE_REQUIRED" : "TASK_PAUSE_EXPIRED");
        }
        assertTaskConfig(root, configEvidence);
        verifySource();
        if ((await pausedRevision()).revision !== atPause || abort.signal.aborted) throw new Error("TASK_CONTINUATION_RECONCILE_REQUIRED");
        verifySource();
        workEvidence.invalidateUnless(atPause);
        if (chat.verification === "passed" && !workEvidence.matches(atPause)) chat.verification = "unverified";
        if (control.work && control.extra) {
          compareTargets=undefined;
          progress=undefined;
          delete execution.goalCount;
          delete execution.goalProgress;
          delete execution.allowRepairReview;
          delete execution.reviewOmission;
          delete execution.priorProgress;
        }
        const attemptRoot = path.join(root, "continuations", randomUUID()); mkdirSync(attemptRoot, { recursive: true });
        continuationRoot = attemptRoot;
        const continuationConfig = createTaskConfig(attemptRoot, config);
        if (continuationConfig.bytes !== configEvidence.bytes) throw new Error("TASK_CONFIG_RECONCILE_REQUIRED");
        result = await executeSession({ ...execution, root: attemptRoot, budgetRoot: root, verifySource, resume: { threadId, turnId, paused: true, ...(control.work ? { work: true as const } : {}) },
          ...(control.work ? { checkpoint: { files, originalPrompt: effectivePrompt } } : {}),
          prompt: control.work ? "继续同一任务，仅执行尚未完成的工作。先前已执行的操作不得自动重放。" + (control.extra ? "\n追加要求：" + control.extra : "") : "继续原任务，只根据已经记录的证据生成结果说明。说明实际改动、验证和未完成事项。不要执行任何工具或重复任何操作。",
          priceConfirmedOn: this.options.pricing.requireCurrent(), beforeOwnerLaunch: directory => {
            assertTaskConfig(root, configEvidence); assertTaskConfig(attemptRoot, continuationConfig); verifyWorkspaceEvidence?.(); registerContinuationOwner(attemptRoot, directory);
          },
          onIdentity: (nextThreadId, nextTurnId) => writePrivate(attemptRoot, "identity.json", JSON.stringify({ threadId: nextThreadId, turnId: nextTurnId })),
        });
        processKnownEnded = result.processesEnded;
        writePrivate(attemptRoot, "outcome.json", JSON.stringify({ ...result, provider: this.profile.provider, model: this.profile.id, taskConfigSha256: configEvidence.sha256 }));
        assertTaskConfig(root, configEvidence); assertTaskConfig(attemptRoot, continuationConfig);
        if (result.status !== "completed") throw new Error(result.code ?? "TASK_CONTINUATION_RECONCILE_REQUIRED");
      }
      control.cleanExit = result.processesEnded && confirmedSessionExit(result);
      chat.error = result.code;
      finalExecution = result.status === "completed" ? "ended" : result.status === "paused" ? "reconcile" : result.status;
      // A disconnected model can leave the charge unresolved even though all
      // local tools have exited. Allow only a frozen, non-applicable preview.
      // No settlement or replay takes place here.
      const pendingPreview = result.code === "API_REQUEST_FAILED_USAGE_UNKNOWN" || result.code === "API_HTTP_400";
      const previewOnly = result.status === "failed" && config.mode === "write" && !continuationRoot &&
        result.processesEnded && confirmedSessionExit(result) && !abort.signal.aborted && (pendingPreview || !this.ledger!.summary().pending) &&
        (pendingPreview ||
        ["BUDGET_TOTAL_LIMIT", "BUDGET_TRIAL_LIMIT", "BUDGET_REQUEST_LIMIT", "API_INPUT_SIZE_LIMIT", "API_RESPONSE_INCOMPLETE",
          "PROJECT_PATCH_DUPLICATE_TARGET", "TASK_PATCH_CONTEXT_MISMATCH", "TASK_TOOL_BATCH_TOO_LARGE",
          "ENGINE_TURN_FAILED", "RPC_FRAME_TOO_LARGE", "RPC_TIMEOUT", "RPC_DISCONNECTED", "API_HTTP_429", "API_HTTP_500", "API_HTTP_502", "API_HTTP_503"].includes(result.code ?? "")) &&
        chat.tools.slice(chat.stats?.toolOffset ?? 0).some(tool=>tool.status==="completed");
      if (result.status !== "completed" && !previewOnly) return;
      if (!previewOnly && result.requests < config.limits.requests) chat.historyCompactionDeadline = budget.deadline;
      const review = await prepared.seal();
      if (chat.verification === "passed" || compareTargets || (!testCommand && !previewOnly && review.changes.length)) {
        const sealed = JSON.parse(readPrivate(prepared.taskDirectory, "private/frozen.json", 32 * 1024 * 1024));
        if (chat.verification==="passed" && !workEvidence.matches(revisionOf(sealed.files, prepared.rootMarker))) chat.verification = "unverified";
        if (!testCommand && !previewOnly && chat.stats) {
          const tools = chat.tools.slice(chat.stats.toolOffset);
          const suite = workEvidence.confirmedSuite(revisionOf(sealed.files, prepared.rootMarker), tools.filter(t => t.status === "failed").length);
          if (suite && tools.every(t => t.status !== "running")) {
            chat.verificationCommand = suite;
            chat.verification = "passed";
            control.suitePassed = true;
          } else if (workEvidence.suiteObserved) {
            control.suitePassed = false;
          }
        }
        if (compareTargets && chat.stats?.plan) {
          const audit=compareTargets(sealed.files,chat.verification==="passed",workEvidence.baselineEvidence);
          chat.stats.plan.results=audit.results;
          if(audit.next.length)chat.stats.plan.next=audit.next;
          else delete chat.stats.plan.next;
          if(!previewOnly && audit.checkpoint)chat.stats.plan.checkpoint=audit.checkpoint;
        }
      }
      assertTaskConfig(root, configEvidence);
      verifyWorkspaceEvidence?.();
      if (continuationRoot) assertTaskConfig(continuationRoot, configEvidence);
      if (config.mode === "read" && review.changes.length) throw new Error("TASK_READ_ONLY_VIOLATION");
      if (pausedSource) promoteContinuationTail(root, pausedSource.outcome, pausedSource.identity);
      if (review.changes.length) {
        const baseline = JSON.parse(readFileSync(path.join(prepared.taskDirectory, "private/baseline.json"), "utf8"));
        const frozen = JSON.parse(readFileSync(path.join(prepared.taskDirectory, "private/frozen.json"), "utf8"));
        const content = (files: { relative: string; base64: string }[], relative: string, hash: string | null) => {
          if (hash === null) return "";
          const file = files.find(file => file.relative === relative); if (!file) throw new Error("REVIEW_CONTENT_MISSING");
          const bytes = Buffer.from(file.base64, "base64"); if (contentHash(bytes) !== hash) throw new Error("REVIEW_CONTENT_CHANGED");
          return bytes.toString("utf8");
        };
        chat.changes = review.changes.map(change => ({ relative: change.relative, kind: change.kind, before: content(baseline.files, change.relative, change.before), after: content(frozen.files, change.relative, change.after), status: previewOnly ? "refused" : "pending" }));
        if (previewOnly) {
          // Intermediate diffs grant no application rights or resumption.
          prepared.close(); task = undefined;
          return;
        }
        chat.reviewId = review.id; this.reviews.set(chat.id, { task: prepared, review, applying: false, verifyEvidence: verifyWorkspaceEvidence });
      } else { prepared.close(); task = undefined; }
    } catch (error) {
      chat.error = safeCode(error, "TASK_FAILED"); finalExecution = chat.error !== "TASK_CONFIG_RECONCILE_REQUIRED" && !pausedSource && processKnownEnded ? abort.signal.aborted ? "stopped" : "failed" : "reconcile";
    } finally {
      // A normal, fully ended failure may release its lock; any unknown process or
      // operation deliberately retains the lock and its durable baseline.
      if (task && processKnownEnded && finalExecution !== "reconcile" && !this.reviews.has(chat.id)) {
        try {
          if (!existsSync(path.join(root, "outcome.json"))) {
            const stoppedBeforeLaunch = JSON.stringify({ provider: this.profile.provider, model: this.profile.id, status: "failed", code: chat.error, threadId: null, turnId: null, cleanExit: true, requests: 0, started: false,
              ...(configSha256 ? { taskConfigSha256: configSha256 } : {}) });
            writePrivate(root, "outcome.json", stoppedBeforeLaunch); writePrivate(chatRoot, "outcome.json", stoppedBeforeLaunch);
          }
          task.close();
        } catch { finalExecution = "reconcile"; chat.error = "REVIEW_RECONCILE_REQUIRED"; }
      }
      if (task && processKnownEnded && finalExecution === "reconcile" && !this.reviews.has(chat.id)) this.unapplied.set(chat.id, task);
      if (this.ledger) { this.recordBudget(this.ledger); this.ledger.close(); this.ledger = undefined; }
      key = "";
      this.preview=undefined;
      if (chat.stats) chat.stats.ended = Date.now();
      chat.execution = finalExecution;
    }
  }
  stop(chatId: string) {
    if (!this.active || this.active.chatId !== chatId) throw new Error("TASK_NOT_RUNNING");
    if (!this.active.compaction) { const chat = this.options.store.chat(chatId)!; if (chat.execution !== "ended") chat.execution = "stopping"; }
    this.active.abort.abort(); this.publish(!this.active.compaction);
  }
  suspendReviews() {
    if (this.busy()) throw new Error("TASK_ALREADY_RUNNING");
    for (const [chatId, entry] of this.reviews) {
      const chat = this.options.store.chat(chatId);
      if (!chat || chat.execution !== "ended") continue;
      entry.task.suspend(); this.reviews.delete(chatId);
    }
    this.options.store.save();
  }
  async reopenReview(chat: Chat, project: Project) {
    this.checkProfile(chat,true);
    if (this.busy()) throw new Error("TASK_ALREADY_RUNNING");
    const recover = !chat.reviewId && chat.error === "RPC_FRAME_TOO_LARGE" && !chat.changes.length;
    if (chat.execution !== "reconcile" || (!chat.reviewId && !recover) || this.reviews.has(chat.id)) throw new Error("REVIEW_UNAVAILABLE");
    this.assertNoCompetingWrite(project, chat.id, "review");
    this.reconciling = true;
    try {
      const chatRoot = path.join(this.options.root, "tasks", chat.id);
      const taskRecordBytes = readPrivate(chatRoot, "task.json"), rawOutcome = readPrivate(chatRoot, "outcome.json", 8192);
      const taskRecord: unknown = JSON.parse(taskRecordBytes);
      const outcome = readCurrentTaskOutcome(chatRoot, rawOutcome);
      const identity = JSON.parse(rawOutcome).status === "paused" ? { threadId: outcome.threadId, turnId: outcome.turnId } : JSON.parse(readPrivate(chatRoot, "identity.json"));
      if (!isObject(taskRecord) || taskRecord.chatId !== chat.id || taskRecord.projectId !== project.id || (!recover && outcome.status !== "completed") || !confirmedSessionExit(outcome) ||
        typeof identity.threadId !== "string" || typeof identity.turnId !== "string" || identity.threadId !== outcome.threadId || identity.turnId !== outcome.turnId ||
        typeof taskRecord.runRoot !== "string" || typeof taskRecord.taskDirectory !== "string" ||
        path.dirname(taskRecord.runRoot).toLowerCase() !== path.join(chatRoot, "turns").toLowerCase()) throw new Error("REVIEW_RECONCILE_REQUIRED");
      const config = verifyTaskConfigRecord(taskRecord.runRoot, taskRecord, outcome);
      const scope = assertWorkspaceTaskBaseline(chatRoot, taskRecord, config);
      const root = taskRecord.runRoot, directory = taskRecord.taskDirectory;
      const checkRecovery = () => {
        const original = JSON.parse(rawOutcome);
        assertCompactionOwnersEnded(chatRoot);
        assertRegisteredTaskOwnerEnded(root);
        if (original.status !== "reconcile" || original.code !== "RPC_FRAME_TOO_LARGE" ||
            !original.cleanExit || !original.processesEnded || original.shutdownTimedOut || original.transportClosedByHost ||
            original.provider !== this.profile.provider || original.model !== this.profile.id ||
            !config || config.snapshot.version !== 1 || config.snapshot.mode !== "write" || taskRecord.mode !== "write" ||
            config.snapshot.projectRoot !== project.path || this.lastBudget.pending || this.budgetError ||
            readPrivate(root,"task.json") !== taskRecordBytes || readPrivate(chatRoot,"task.json") !== taskRecordBytes ||
            readPrivate(root,"identity.json") !== readPrivate(chatRoot,"identity.json") ||
            readPrivate(root,"outcome.json") !== rawOutcome || readPrivate(chatRoot,"outcome.json") !== rawOutcome)
          throw new Error("REVIEW_RECONCILE_REQUIRED");
        verifyTaskConfigRecord(root, taskRecord, original);
      };
      if (recover) checkRecovery();
      const verifyEvidence = scope ? () => requireWorkspaceEvidence(() =>
        readPrivate(chatRoot, "task.json") === taskRecordBytes && readPrivate(chatRoot, "outcome.json", 8192) === rawOutcome &&
        assertWorkspaceTaskBaseline(chatRoot, taskRecord, config)?.sha256 === scope.sha256) : undefined;
      await verifyCompletedHistory(this.options.engine, taskRecord.runRoot, path.join(chatRoot, "home"), identity.threadId, identity.turnId, false, this.options.shell, this.options.scriptDirectory);
      const current = scope ? await this.options.guard.captureScoped(project.path, scope.scope.relative).catch(() => { throw new Error("REVIEW_SCOPE_CHANGED"); }) : undefined;
      if (current && scope && (current.rootIdentity !== scope.rootIdentity || current.scope.identity !== scope.scope.identity)) throw new Error("REVIEW_SCOPE_CHANGED");
      const currentRootIdentity = current?.rootIdentity ?? await this.options.guard.rootIdentity(project.path);
      verifyEvidence?.();
      const storage = path.join(this.options.root, "reviews");
      if (recover) {
        checkRecovery();
        assertNeverApplied(directory);
        const held = this.unapplied.get(chat.id);
        let id: string;
        if (held) {
          if (held.taskDirectory !== directory || held.originalRootIdentity !== currentRootIdentity) throw new Error("REVIEW_PROJECT_CHANGED");
          id = (await held.seal()).id;
          held.suspend();
          this.unapplied.delete(chat.id);
        } else {
          id = await recoverUnsealedReview(project.path, storage, directory, this.options.guard);
        }
        // Preserve the failed transport outcome. Only a fresh terminal-history
        // proof and a sealed handoff permit this explicit, manual review.
        writePrivate(root, "recovered-review.json", JSON.stringify({ id, outcome:contentHash(rawOutcome), task:contentHash(taskRecordBytes) }));
        chat.reviewId = id;
        chat.verification = "unverified";
      }
      if (!chat.reviewId) throw new Error("REVIEW_UNAVAILABLE");
      const task = restoreReviewWorkspace(project.path, storage, directory, chat.reviewId, this.options.guard, currentRootIdentity, current?.scope);
      this.reviews.set(chat.id, { task, review: task.review, applying: false, verifyEvidence });
      // The current workspace.json display is not authority for frozen bytes or
      // partial results. Reconstruct the visible review from verified evidence.
      const baseline = JSON.parse(readPrivate(task.taskDirectory, "private/baseline.json", 24 * 1024 * 1024));
      const frozen = JSON.parse(readPrivate(task.taskDirectory, "private/frozen.json", 24 * 1024 * 1024));
      const bytes = (files: { relative: string; base64: string }[], relative: string) => Buffer.from(files.find(file => file.relative === relative)?.base64 ?? "", "base64").toString("utf8");
      chat.changes = task.review.changes.map(change => {
        const outcome = task.outcomes.find(item => item.relative === change.relative);
        return { relative: change.relative, kind: change.kind, before: bytes(baseline.files, change.relative), after: bytes(frozen.files, change.relative),
          status: outcome?.status ?? "pending", ...(outcome?.appliedHunks ? { appliedHunks: outcome.appliedHunks } : {}) };
      });
      if (chat.changes.some(({ appliedHunks }) => appliedHunks && appliedHunks.selected < appliedHunks.total)) chat.verification = "unverified";
      if (!chat.changes.some(c => c.status === "pending")) { task.close(); this.reviews.delete(chat.id); }
      chat.execution = "ended"; chat.error = null; this.publish();
    } finally { this.reconciling = false; }
  }
  async deleteChat(chat: Chat) {
    if (this.busy() || this.reviews.has(chat.id)) throw new Error("CHAT_DELETE_REFUSED");
    assertCompactionOwnersEnded(path.join(this.options.root, "tasks", chat.id));
    prepareChatDeletion(this.options.root, chat);
    this.reconciling = true;
    chat.execution = "reconcile"; chat.error = "CHAT_DELETE_INCOMPLETE";
    try {
      this.publish();
      await performChatDeletion(this.options.root, chat.id);
      deleteRecoveryReport(this.options.root, chat);
      this.options.store.forget(chat.id); finishChatDeletion(this.options.root, chat.id);
      this.options.notify();
    } finally { this.reconciling = false; }
  }
  async reconcileTask(chat: Chat, project: Project) {
    if (this.busy() || !["reconcile", "failed", "stopped"].includes(chat.execution) || chat.error === "CHAT_DELETE_INCOMPLETE") throw new Error("TASK_RECOVERY_UNAVAILABLE");
    assertCompactionOwnersEnded(path.join(this.options.root, "tasks", chat.id));
    this.reconciling = true;
    try {
      this.publish(false);
      const report = await reconcileTaskRecords(this.options.root, chat, project, target => verifyCompletedHistory(this.options.engine,
        target.root, target.home, target.threadId, target.turnId, target.allowInterrupted, this.options.shell, this.options.scriptDirectory));
      saveRecoveryReport(this.options.root, chat, report);
      return report;
    } finally { this.reconciling = false; this.publish(false); }
  }
  async abandonIsolated(chat: Chat, project: Project) {
    this.checkProfile(chat,true);
    if (this.busy() || this.reviews.has(chat.id) || chat.execution !== "reconcile" || chat.reviewId || chat.changes.length) throw new Error("TASK_ABANDON_RECONCILE_REQUIRED");
    assertCompactionOwnersEnded(path.join(this.options.root, "tasks", chat.id));
    this.reconciling = true;
    try {
      if (await abandonUnstartedTask(this.options.root, chat, project, this.options.guard)) {
        chat.execution = "stopped"; chat.verification = "unverified"; chat.error = "TASK_ISOLATED_ABANDONED"; this.publish(); return;
      }
      const chatRoot = path.join(this.options.root, "tasks", chat.id);
      const task = JSON.parse(readPrivate(chatRoot, "task.json")), rawOutcome = readPrivate(chatRoot, "outcome.json");
      const original: Record<string, unknown> = JSON.parse(rawOutcome);
      if (task.chatId !== chat.id || task.projectId !== project.id || typeof task.runRoot !== "string" ||
        path.dirname(task.runRoot).toLowerCase() !== path.join(chatRoot, "turns").toLowerCase()) throw new Error("TASK_ABANDON_RECONCILE_REQUIRED");
      let tail: ReturnType<typeof readContinuationTail> = null;
      let originalIdentity: Record<string, unknown> | undefined;
      if (original.status === "paused") {
        const rawIdentity = readPrivate(task.runRoot, "identity.json", 8192);
        const identity: unknown = JSON.parse(rawIdentity);
        if (!isObject(identity) || readPrivate(task.runRoot, "outcome.json", 8192) !== rawOutcome || rawIdentity !== readPrivate(chatRoot, "identity.json", 8192)) {
          throw new Error("TASK_CONTINUATION_RECONCILE_REQUIRED");
        }
        originalIdentity = identity; tail = readContinuationTail(task.runRoot, original, identity);
      }
      const outcome = tail?.outcome ?? original;
      // Abandonment still performs its own read-only history check below. An
      // empty owned job establishes process exit even when the interrupted
      // operation itself is uncertain; it does not authorize apply or replay.
      if (!(tail || confirmedSessionExit(outcome) || outcome.processesEnded === true) || typeof outcome.threadId !== "string" ||
        !(typeof outcome.turnId === "string" || outcome.turnId === null && outcome.requests === 0)) throw new Error("TASK_ABANDON_RECONCILE_REQUIRED");
      if (outcome.turnId !== null) {
        const identity = tail?.identity ?? JSON.parse(readPrivate(task.runRoot, "identity.json"));
        if (identity.threadId !== outcome.threadId || identity.turnId !== outcome.turnId) throw new Error("TASK_ABANDON_RECONCILE_REQUIRED");
      }
      const taskId = path.basename(task.taskDirectory);
      if (!/^[a-f0-9-]{36}$/.test(taskId) || path.resolve(task.taskDirectory).toLowerCase() !== path.join(this.options.root, "reviews", taskId).toLowerCase()) throw new Error("REVIEW_STORAGE_INVALID");
      const evidence = assertNeverApplied(task.taskDirectory);
      const expectedTurn = outcome.turnId ?? (typeof task.previousTurnId === "string" ? task.previousTurnId : null);
      const terminal = await verifyCompletedHistory(this.options.engine, tail?.attemptRoot ?? task.runRoot, path.join(chatRoot, "home"), outcome.threadId, expectedTurn, true, this.options.shell, this.options.scriptDirectory);
      if (tail && originalIdentity && JSON.stringify(readContinuationTail(task.runRoot, original, originalIdentity)?.evidence) !== JSON.stringify(tail.evidence)) throw new Error("TASK_CONTINUATION_RECONCILE_REQUIRED");
      writePrivate(task.runRoot, "abandoned.json", JSON.stringify({ taskId, threadId: outcome.threadId, turnId: outcome.turnId, terminal, reason: "explicit-user-abandonment" }));
      const held = this.unapplied.get(chat.id);
      if (held) {
        const baseline = JSON.parse(readPrivate(task.taskDirectory, "private/baseline.json", 24 * 1024 * 1024));
        writePrivate(task.taskDirectory, "private/abandoned.json", JSON.stringify({ taskId, projectId: baseline.projectId, journalHash: contentHash(evidence.journal), reason: "explicit-user-abandonment" }));
        held.close(); this.unapplied.delete(chat.id);
      } else await abandonStoppedIsolatedWorkspace(project.path, path.join(this.options.root, "reviews"), task.taskDirectory, this.options.guard);
      chat.execution = "stopped"; chat.verification = "unverified"; chat.error = "TASK_ISOLATED_ABANDONED"; this.publish();
    } finally { this.reconciling = false; }
  }
  async stopAll() {
    this.connectionAbort?.abort();
    const active = this.active;
    if (active) {
      this.stop(active.chatId);
      try { await active.done; }
      catch (error) { if (!active.compaction || !(error instanceof Error) || error.message !== "TASK_USER_STOP") throw error; }
    }
    const deadline = Date.now() + 30_000;
    while (this.busy() && Date.now() < deadline) await new Promise<void>(resolve => setTimeout(resolve, 50));
    if (this.busy()) throw new Error("REVIEW_APPLICATION_RUNNING");
  }
  previewHunks(chat: Chat, reviewId: string, relative: string) {
    const entry = this.reviews.get(chat.id);
    if (!entry || entry.applying || chat.execution !== "ended" || entry.review.id !== reviewId) throw new Error("REVIEW_UNAVAILABLE");
    return entry.task.previewHunks(reviewId, relative);
  }
  // Only invoked by the live turn that created this review. Recovery, opening
  // an older chat and changing the preference never grant permission to replay.
  private async applyFinishedTurn(chat: Chat, project: Project, config: TaskConfigSnapshot, control: TaskControl, signal: AbortSignal) {
    const stats = chat.stats, reviewId = chat.reviewId;
    if (!stats || !reviewId || !chat.changes.length) return;
    stats.autoApply = "review";
    if (!control.cleanExit || chat.error || this.lastBudget.pending || !this.options.undo || chat.changes.some(c => c.status !== "pending")) return;
    if (chat.changes.some(c => c.kind === "delete")) { stats.autoApply = "delete"; return; }
    const command = taskVerificationCommand(config);
    const tools = chat.tools.slice(stats.toolOffset);
    if (command ? chat.verification !== "passed" || chat.verificationCommand !== command :
        chat.verification === "failed" || control.suitePassed === false || (!control.suitePassed && tools.some(tool => tool.status !== "completed"))) {
      stats.autoApply = "checks";
      return;
    }
    // Persist a resumable manual review before the first possible write.
    this.options.store.save();
    try {
      control.verifyConfig?.();
      await this.apply(chat, project, reviewId, chat.changes.map(c => c.relative), undefined, signal);
    } catch (error) {
      if (error instanceof Error && error.message === "REVIEW_AUTO_CONFLICT") stats.autoApply = "conflict";
      else if (chat.changes.some(c => c.status !== "pending")) throw error;
    }
  }
  async apply(chat: Chat, project: Project, reviewId: string, files: string[], hunkSelection?: ReviewHunkSelection, automatic?: AbortSignal) {
    const entry = this.reviews.get(chat.id);
    if (!entry || entry.applying || chat.execution !== "ended" || entry.review.id !== reviewId) throw new Error("REVIEW_UNAVAILABLE");
    this.assertNoCompetingWrite(project, chat.id, "review");
    entry.applying = true;
    try {
      const undo = this.options.undo;
      let hooks: ReviewApplyHooks | undefined;
      if (undo || entry.task.originalRootIdentity) {
        const rootIdentity = await this.options.guard.rootIdentity(project.path);
        if (entry.task.originalRootIdentity && rootIdentity !== entry.task.originalRootIdentity) throw new Error("REVIEW_PROJECT_CHANGED");
        if (undo) {
          const taskId = path.basename(entry.task.taskDirectory), writeScope = entry.task.writeScope;
          hooks = { rootIdentity, ...(writeScope ? { writeScope } : {}),
            begin: (change, before) => undo.beginApplication(project, taskId, reviewId, change, before, rootIdentity, writeScope),
            finish: (token, outcome) => undo.finishApplication(project, token, outcome) };
        }
      }
      entry.verifyEvidence?.();
      const results = await entry.task.apply(reviewId, files, undefined, hooks, hunkSelection, automatic);
      for (const result of results) {
        const change = chat.changes.find(change => change.relative === result.relative)!;
        change.status = result.status;
        if (result.status === "applied") {
          project.files = project.files.filter(f=>f!==result.relative);
          if (change.kind!=="delete") project.files.push(result.relative);
          project.files.sort();
        }
        if (result.appliedHunks) {
          change.appliedHunks = result.appliedHunks;
          if (result.appliedHunks.selected < result.appliedHunks.total) chat.verification = "unverified";
        }
      }
      if (automatic && chat.stats) {
        if (chat.changes.every(c => c.status === "applied")) chat.stats.autoApply = "applied";
        else if (results.some(r => r.status === "conflict")) chat.stats.autoApply = "conflict";
      }
      if (results.some(result => result.code === "GUARD_ROOT_CHANGED")) chat.error = "REVIEW_PROJECT_CHANGED";
      else if (results.some(result => result.code === "GUARD_SCOPE_CHANGED" || result.code === "GUARD_SCOPE_MISSING")) chat.error = "REVIEW_SCOPE_CHANGED";
      else if (chat.error === "REVIEW_PROJECT_CHANGED" || chat.error === "REVIEW_SCOPE_CHANGED") chat.error = null;
      if (results.some(result => result.status === "needs-reconcile")) { chat.execution = "reconcile"; chat.error = "REVIEW_RECONCILE_REQUIRED"; }
      else if (chat.changes.every(change => change.status !== "pending")) {
        if(!automatic && entry.task.originalRootIdentity)rememberApplied(chat,JSON.stringify([entry.task.originalRootIdentity,entry.task.writeScope??null]),entry.review.changes);
        entry.task.close();
        this.reviews.delete(chat.id);
      }
      this.publish();
    } finally { entry.applying = false; }
  }
  discard(chat: Chat, reviewId: string) {
    const entry = this.reviews.get(chat.id);
    if (!entry || entry.applying || chat.execution !== "ended" || entry.review.id !== reviewId) throw new Error("REVIEW_UNAVAILABLE");
    entry.task.close(); this.reviews.delete(chat.id);
    for (const change of chat.changes) if (change.status === "pending") change.status = "refused";
    this.publish();
  }
}
