import { validProfile, type ExecutionProfile } from "./execution.js";
import { validMediaRun, type MediaRun, type MediaMessage } from "./media.js";
import { validFrames } from "./video.js";
import { isProvider, validProviderKey, type ProviderId } from "./providers.js";
import { REVIEW_CHANGE_LIMIT } from "./project-limits.js";
import type { RecoveryReport } from "./recovery.js";
export type TaskMode = "read" | "write";
export type ExecutionState = "idle" | "running" | "waiting" | "paused" | "stopping" | "stopped" | "failed" | "reconcile" | "ended";
export type VerificationState = "passed" | "failed" | "unverified" | "not-applicable";
export type VerificationSettings = { revision: string; command: string };
export type TaskTemplate = { id: string; title: string; text: string };
export type TaskTemplateLibrary = { revision: string; templates: TaskTemplate[] };
export type UndoFile = { relative: string; action: "restore-modified" | "remove-created" | "recreate-deleted"; status: "ready" | "conflict" | "restored" | "refused" | "needs-reconcile" };
export type UndoPreview = { projectId: string; status: "none" | "ready" | "finished" | "needs-reconcile"; revision?: string; files: UndoFile[] };
export type ReviewHunk = { id: string; beforeStart: number; beforeLines: number; afterStart: number; afterLines: number; beforePreview: string; afterPreview: string };
export type ReviewHunkPlan = { reviewId: string; relative: string; planId: string; hunks: ReviewHunk[] };
export type AppliedHunks = { selected: number; total: number };
export const TASK_TEMPLATE_TITLE_LIMIT = 80;
export const TASK_TEXT_LIMIT = 8000;
export type Project = { id: string; name: string; path: string; files: string[]; excluded: number; testCommand?: string; settingsRevision?: string; settingsError?: string };
export type ProjectHealthSource = { relative: string; sha256: string; field?: string; line?: number };
export type ProjectCommandSuggestion = { name: string; command: string; sources: ProjectHealthSource[] };
export type ProjectHealthReport = {
  projectId: string; sourceRevision: string; projectKind: "javascript" | "typescript" | "unknown";
  manifest: "missing" | "invalid" | "single-package" | "workspace";
  packageManager: "npm" | "pnpm" | "yarn" | "bun" | "unknown" | "conflict";
  dependencyState: "not-declared" | "missing" | "found-unverified" | "unknown";
  files: number; excluded: number; lockfiles: string[]; documentation: ProjectHealthSource[]; suggestions: ProjectCommandSuggestion[];
  warnings: ("package-manager-conflict" | "document-script-missing")[]; nodeRequirement?: string;
};
export type NodeReadiness = { status: "ready" | "unavailable" | "failed" | "timed-out"; version?: string };
export type DependencyCheck = { name: string; kind: "runtime" | "development" | "optional" | "peer";
  state: "matches-lock" | "missing" | "not-installed-optional" | "version-mismatch" | "metadata-invalid" | "unsupported" | "unverified";
  expectedVersion?: string; installedVersion?: string };
export type DependencyReport = { status: "checked" | "not-declared" | "unsupported" | "unverified"; entries: DependencyCheck[]; sourceRevision?: string; code?: string };
export type ProjectReadiness = { projectId: string; node: NodeReadiness; dependencies: DependencyReport };
export type WorkspacePackage = { relative: string; name: string; hasTest: boolean; hasDeclaredDependencies: boolean };
export type ProjectWorkspacesReport = { status: "available" | "not-workspace" | "unsupported" | "unverified";
  packages: WorkspacePackage[]; sourceRevision?: string; code?: string };
export type WorkspaceSelectionView = { revision: string; current: { relative: string; name: string; sourceRevision: string } | null };
export type Message = { id: string; role: "user" | "assistant"; text: string; media?: MediaMessage };
export type ToolRecord = { id: string; title: string; status: "running" | "completed" | "failed"; output: string; exitCode: number | null };
export type Change = { relative: string; kind: "add" | "modify" | "delete"; before: string; after: string; status: "pending" | "applied" | "conflict" | "refused" | "needs-reconcile"; appliedHunks?: AppliedHunks };
export type RequestContextInfo = { runId: string; requestOrdinal: number; serializedBytes: number; maxBytes: number; blocked: boolean;
  estimatedInputTokenUpperBound?: number; maxInputTokens?: number; blockedReason?: "bytes" | "tokens" };
export type TurnStats = { autoApply?: "applied" | "delete" | "checks" | "conflict" | "review"; plan?: import("./task-plan.js").PlanView; confirmedTools?:number; started: number; ended?: number; toolOffset: number; messageOffset: number; requestCap: number; toolCap: number;
  used: number; available: number | null; pressure?: number; retried?: boolean; retryTruncation?: boolean; recoveringOutput?: boolean; outputLimit?: number; splitPatch?: boolean;
  truncationAttempts?: number; checkedPatches?: number; reducedReads?: boolean; autoCompacted?: boolean; replannedBatch?: boolean; replannedPatch?: boolean; recheckedFailure?:boolean; recheckedOmission?:boolean };
export type Chat = { projectMemory?:unknown; stats?: TurnStats; provider?: ProviderId; model?: string; id: string; projectId: string; title: string; mode: TaskMode; execution: ExecutionState; verification: VerificationState; messages: Message[]; tools: ToolRecord[]; changes: Change[]; error: string | null; reviewId: string | null; baselineExit?: number; verificationCommand?: string; requestContext?: RequestContextInfo; historyCompacted?: true; historyCompactionDeadline?: number };
export type RuntimeInfo = { engine: boolean; shell: boolean; node: boolean; key: boolean; ready: boolean; platform: string; bundled?: boolean };
export type BudgetInfo = { currency?: "CNY" | "USD"; committed: number; unknown: number; estimated: number; limit: number; perTask: number; amountUncapped?: true; pending: number; pendingCost: number; revision: string; configured: boolean; scope: "development" | "personal"; error: string | null };
export type Playback = { projectId:string; entry:string; running:boolean; output:string; exitCode?:number|null; stopped?:boolean };
export type AppState = { autoApply?: boolean; liveText?: string; playback?: Playback; revision: number; provider: ProviderId; busy: boolean; projects: Project[]; chats: Chat[]; activeChatId: string | null; runtime: RuntimeInfo; budget: BudgetInfo; pricing: { confirmedOn: string; current: boolean; source: string; reference: string }; version: string; executionAvailable: boolean; workspaceSelection?: { projectId: string; selection: WorkspaceSelectionView }; historyCompactionNeedsCheck?: true; taskPause?: "available" | "requested" };
export type FilePreview = { relative: string; text: string };
type ProviderTarget = { provider?: ProviderId };
export type Command =
  | MediaRun
  | { type: "media-stop"; chatId: string }
  | { type: "video-export"; chatId:string; frames:string[] }
  | { type: "media-read" | "media-export"; chatId: string; messageId: string }
  | { type: "snapshot" }
  | { type: "set-auto-apply"; enabled: boolean }
  | { type: "set-provider"; provider: ProviderId }
  | { type: "choose-project" }
  | { type: "new-chat"; projectId: string }
  | { type: "inspect-project"; projectId: string }
  | { type: "check-project-readiness"; projectId: string }
  | { type: "inspect-project-workspaces"; projectId: string }
  | { type: "set-project-workspace"; projectId: string; expectedRevision: string; selection: { relative: string; sourceRevision: string } | null }
  | { type: "list-task-templates" }
  | { type: "save-task-template"; expectedRevision: string; title: string; text: string; templateId?: string }
  | { type: "delete-task-template"; expectedRevision: string; templateId: string }
  | { type: "preview-project-undo"; projectId: string }
  | { type: "restore-project-undo"; projectId: string; expectedRevision: string }
  | { type: "select-chat"; chatId: string }
  | { type: "set-mode"; chatId: string; mode: TaskMode }
  | { type: "show-folder" | "run-project" | "stop-project"; projectId: string }
  | { type: "search-local"; projectId: string; text: string }
  | { type: "save-draft"; chatId: string; text: string }
  | { type: "read-draft"; chatId: string }
  | { type: "open-file"; projectId: string; relative: string }
  | (ProviderTarget & { type: "set-key"; key: string })
  | (ProviderTarget & { type: "delete-key" })
  | (ProviderTarget & { type: "check-connection" })
  | (ProviderTarget & { type: "confirm-price" })
  | (ProviderTarget & { type: "open-pricing" })
  | (ProviderTarget & { type: "configure-budget"; totalMicros: number; trialMicros: number })
  | { type: "disable-budget-amount-cap"; provider: ProviderId }
  | (ProviderTarget & { type: "account-unknown"; revision: string })
  | (ProviderTarget & { type: "recover-budget-lock" })
  | { type: "set-test-command"; projectId: string; command: string; expectedRevision?: string }
  | { type: "send"; profile?: ExecutionProfile; chatId: string; text: string }
  | { type: "send-workspace"; profile?: ExecutionProfile; chatId: string; text: string; expectedSelectionRevision: string }
  | { type: "compact-history"; chatId: string }
  | { type: "pause-at-safe-point"; chatId: string }
  | { type: "continue-work"; chatId: string; text: string }
  | { type: "continue-summary"; chatId: string }
  | { type: "stop"; chatId: string }
  | { type: "reopen-review"; chatId: string }
  | { type: "delete-chat"; chatId: string }
  | { type: "abandon-isolated"; chatId: string }
  | { type: "reconcile-task"; chatId: string }
  | { type: "read-recovery"; chatId: string }
  | { type: "prepare-recovery-draft"; chatId: string }
  | { type: "apply"; chatId: string; reviewId: string; files: string[] }
  | { type: "preview-review-hunks"; chatId: string; reviewId: string; relative: string }
  | { type: "apply-review-hunks"; chatId: string; reviewId: string; relative: string; planId: string; hunks: string[] }
  | { type: "discard"; chatId: string; reviewId: string }
  | { type: "window"; action: "minimize" | "maximize" | "close" };
export type Reply = { ok: true; media?: { png?: string; cancelled?: boolean; messageId?: string }; draft?: string; matches?: { chats:string[]; files:string[] }; state: AppState; file?: FilePreview; projectHealth?: ProjectHealthReport; projectReadiness?: ProjectReadiness;
  projectWorkspaces?: { projectId: string; report: ProjectWorkspacesReport; selection: WorkspaceSelectionView };
  projectWorkspaceSelection?: { projectId: string; selection: WorkspaceSelectionView }; templateLibrary?: TaskTemplateLibrary; undoPreview?: UndoPreview;
  hunkPlan?: ReviewHunkPlan; connectionVerified?: boolean; connectionProvider?: ProviderId; recovery?: RecoveryReport | null } | { ok: false; code: string };
export type DesktopAPI = { request: (command: Command) => Promise<Reply>; subscribe: (listener: (state: AppState) => void) => () => void };

const id = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
const revision = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const filePath = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length < 512 && !/[\x00-\x1f]/.test(value);
const boundedText = (value: unknown, limit: number): value is string => typeof value === "string" && value.length <= limit && value.trim().length > 0 && !value.includes("\0");
export const validTemplateTitle = (value: unknown): value is string => boundedText(value, TASK_TEMPLATE_TITLE_LIMIT);
export const validTaskText = (value: unknown): value is string => boundedText(value, TASK_TEXT_LIMIT);
export function validCommand(value: unknown): value is Command {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  const exact = (...keys: string[]) => Object.keys(data).length === keys.length && keys.every(key => key in data);
  const profiled = (...keys: string[]) => exact(...keys) || validProfile(data.profile) && exact(...keys, "profile");
  const targeted = (...keys: string[]) => data.provider === undefined ? exact(...keys) : isProvider(data.provider) && exact(...keys, "provider");
  switch (data.type) {
    case "media-run": return exact("type", "provider", "chatId", "mode", "prompt", "png") && isProvider(data.provider) &&
      (data.provider === "openai" || data.mode === "view" || data.mode === "code") && id(data.chatId) && validMediaRun(data.mode, data.prompt, data.png);
    case "media-stop": return exact("type", "chatId") && id(data.chatId);
    case "video-export": return exact("type","chatId","frames") && id(data.chatId) && validFrames(data.frames);
    case "media-read": case "media-export": return exact("type", "chatId", "messageId") && id(data.chatId) && id(data.messageId);
    case "snapshot": case "choose-project": case "list-task-templates": return exact("type");
    case "save-task-template": return (exact("type", "expectedRevision", "title", "text") ||
      exact("type", "expectedRevision", "title", "text", "templateId") && id(data.templateId)) && revision(data.expectedRevision) && validTemplateTitle(data.title) && validTaskText(data.text);
    case "delete-task-template": return exact("type", "expectedRevision", "templateId") && revision(data.expectedRevision) && id(data.templateId);
    case "preview-project-undo": return exact("type", "projectId") && id(data.projectId);
    case "restore-project-undo": return exact("type", "projectId", "expectedRevision") && id(data.projectId) && revision(data.expectedRevision);
    case "delete-key": case "check-connection": case "confirm-price": case "open-pricing": case "recover-budget-lock": return targeted("type");
    case "configure-budget": return targeted("type", "totalMicros", "trialMicros") && Number.isSafeInteger(data.totalMicros) && Number.isSafeInteger(data.trialMicros) && Number(data.totalMicros) >= 250_000 && Number(data.totalMicros) <= 1_000_000_000 && Number(data.trialMicros) >= 250_000 && Number(data.trialMicros) <= Number(data.totalMicros);
    case "disable-budget-amount-cap": return exact("type", "provider") && isProvider(data.provider);
    case "account-unknown": return targeted("type", "revision") && typeof data.revision === "string" && /^[a-f0-9]{64}$/.test(data.revision);
    case "set-auto-apply": return exact("type", "enabled") && typeof data.enabled === "boolean";
    case "set-provider": return exact("type", "provider") && isProvider(data.provider);
    case "set-key": return targeted("type", "key") && validProviderKey(data.key, "openai");
    case "set-test-command": return (exact("type", "projectId", "command") || exact("type", "projectId", "command", "expectedRevision") &&
      typeof data.expectedRevision === "string" && /^[a-f0-9]{64}$/.test(data.expectedRevision)) && id(data.projectId) &&
      typeof data.command === "string" && data.command.length <= 2048 && !data.command.includes("\0");
    case "send": return profiled("type", "chatId", "text") && id(data.chatId) && validTaskText(data.text);
    case "send-workspace": return profiled("type", "chatId", "text", "expectedSelectionRevision") && id(data.chatId) && validTaskText(data.text) && revision(data.expectedSelectionRevision);
    case "continue-work": return exact("type", "chatId", "text") && id(data.chatId) && (data.text === "" || validTaskText(data.text));
    case "stop": case "reopen-review": case "delete-chat": case "abandon-isolated": case "reconcile-task": case "read-recovery": case "compact-history":
    case "prepare-recovery-draft": case "pause-at-safe-point": case "continue-summary": return exact("type", "chatId") && id(data.chatId);
    case "apply": return exact("type", "chatId", "reviewId", "files") && id(data.chatId) && typeof data.reviewId === "string" && /^[a-f0-9]{64}$/.test(data.reviewId) && Array.isArray(data.files) && data.files.length > 0 && data.files.length <= REVIEW_CHANGE_LIMIT && data.files.every(file => typeof file === "string" && file.length < 512);
    case "preview-review-hunks": return exact("type", "chatId", "reviewId", "relative") && id(data.chatId) && revision(data.reviewId) && filePath(data.relative);
    case "apply-review-hunks": return exact("type", "chatId", "reviewId", "relative", "planId", "hunks") && id(data.chatId) && revision(data.reviewId) &&
      filePath(data.relative) && revision(data.planId) && Array.isArray(data.hunks) && data.hunks.length > 0 && data.hunks.length <= 128 && data.hunks.every(revision);
    case "discard": return exact("type", "chatId", "reviewId") && id(data.chatId) && typeof data.reviewId === "string" && /^[a-f0-9]{64}$/.test(data.reviewId);
    case "new-chat": case "inspect-project": case "check-project-readiness": case "inspect-project-workspaces":
      return exact("type", "projectId") && id(data.projectId);
    case "set-project-workspace": {
      if (!exact("type", "projectId", "expectedRevision", "selection") || !id(data.projectId) || !revision(data.expectedRevision)) return false;
      if (data.selection === null) return true;
      if (!data.selection || typeof data.selection !== "object" || Array.isArray(data.selection)) return false;
      const selection = data.selection as Record<string, unknown>;
      return Object.keys(selection).length === 2 && Object.hasOwn(selection, "relative") && Object.hasOwn(selection, "sourceRevision") &&
        filePath(selection.relative) && revision(selection.sourceRevision);
    }
    case "select-chat": return exact("type", "chatId") && id(data.chatId);
    case "set-mode": return exact("type", "chatId", "mode") && id(data.chatId) && (data.mode === "read" || data.mode === "write");
    case "read-draft": return exact("type","chatId") && id(data.chatId);
    case "save-draft": return exact("type","chatId","text") && id(data.chatId) && typeof data.text === "string" && data.text.length<=16000;
    case "show-folder": case "run-project": case "stop-project": return exact("type","projectId") && id(data.projectId);
    case "search-local": return exact("type","projectId","text") && id(data.projectId) && validTaskText(data.text) && data.text.length<=120;
    case "open-file": return exact("type", "projectId", "relative") && id(data.projectId) && filePath(data.relative);
    case "window": return exact("type", "action") && ["minimize", "maximize", "close"].includes(String(data.action));
    default: return false;
  }
}

// Legacy IPC without a target is DeepSeek-only; never infer a credential target from navigation.
export function commandProvider(command: Command): ProviderId | undefined {
  if (command.type === "media-run") return command.provider;
  return ["set-key", "delete-key", "check-connection", "confirm-price", "open-pricing", "configure-budget", "disable-budget-amount-cap", "account-unknown", "recover-budget-lock"].includes(command.type) ? ("provider" in command ? command.provider : undefined) ?? "deepseek" : undefined;
}
