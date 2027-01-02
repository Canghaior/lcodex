import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BudgetLedger } from "../../../validation/budget.js";
import { configureTk, stagePython, projectType } from "../projects/language.js";
import { compactFlashHistory, FLASH_TRANSCRIPT_BYTES } from "./flash-history.js";
import { fitRequest, retryLookup } from "./pressure.js";
import { projectIndex } from "./project-index.js";
import { DEEPSEEK_DESKTOP_BYTES, PROJECT_MAX_INPUT_BYTES, sendBoundedModel, estimateReservation, type RequestEnvelope } from "../../../validation/deepseek-request.js";
import { localDay } from "../storage/pricing.js";
import { FLASH_OUTPUT } from "../../../validation/deepseek-model.js";
import { flashEffort, PROFILES } from "../../shared/execution.js";
import { prepareEngineModelRequest } from "../../../validation/engine-model-request.js";
import { isolatedEnvironment } from "../../../validation/isolated-env.js";
import { validationCatalog } from "../../../validation/model-catalog.js";
import { OPENAI_DESKTOP_CONTEXT, providerProfile, type ProviderId } from "../../shared/providers.js";
import { assertNoKnownSecrets } from "../../../validation/outbound-data.js";
import { desktopCommandContract, desktopCommandHistory } from "../../../validation/desktop-command-contract.js";
import { validWritableSubdirectory } from "../../../validation/project-tool-policy.js";
import { SessionProgress, assertFinalAnswer } from "../../../validation/session-progress.js";
import { DESKTOP_RPC_BYTES, isObject, JsonLineRpc, readLatestTurn } from "../../../validation/rpc.js";
import { TaskLimits, TASK_LIMITS } from "../../../validation/task-limits.js";
import { ToolResponseGate } from "../../../validation/tool-response-gate.js";
import { stopAndReadThread } from "../../../validation/workflow-lifecycle.js";
import type { TaskMode } from "../../shared/contracts.js";
import { privatePath, readPrivate, writePrivate } from "../../../validation/private-files.js";
import { spawnOwnedEngine } from "../../../validation/owned-engine.js";
import { closeAfterUnload, observeShutdown } from "./engine-shutdown.js";
import { verifyCompletedHistory } from "./history.js";
import { assertRolloutInterrupted, assertRolloutTurnWorkspace, captureRollout } from "./compaction-evidence.js";
import { readTaskBudgetContext, TASK_LIMITS_FILE, type TaskBudgetBinding } from "./task-budget-context.js";

import type { WorkEvidence } from "./work-evidence.js";
import { misplacedHunk } from "./patch-context.js";
import { claimsCompletion, planInstruction } from "./task-plan.js";
import { MAX_BATCH_TOOLS } from "../../../validation/serial-response.js";

export type EngineOptions = { workEvidence?: WorkEvidence; patchSnapshot?:()=>Promise<Parameters<typeof misplacedHunk>[1]>; visualFiles?: string[]; sourceFiles?: string[]; provider?: ProviderId; engine: string; shell: string; node: string; root: string; workspace: string; privateDir: string; original: string; rootMarker: string;
  readOnlyAssets: string[]; readOnlyDirectories: string[]; mode: TaskMode; prompt: string; testCommand: string; key: string; ledger: BudgetLedger;
  signal: AbortSignal; onEvent: (method: string, params: unknown) => void; onIdentity: (threadId: string, turnId: string) => void;
  fetchImpl?: typeof fetch; historyHome?: string; resume?: { threadId: string; turnId: string; paused?: true; work?: true }; onProcessStarted?: () => void; priceConfirmedOn: string; projectFiles?: string[]; scriptDirectory?: string;
  runtimeRoot?: string; spawnImpl?: typeof spawnOwnedEngine; budgetBinding?: TaskBudgetBinding; policy?: typeof TASK_LIMITS;
  developmentOutputCap?: 1536;
  developmentSummaryCap?: 4096;
  goalCount?: number;
  priorProgress?: string;
  goalProgress?: () => string;
  allowRepairReview?:boolean;
  reviewOmission?: () => boolean;
  verifySource?: () => void; pauseForSummary?: () => boolean; budgetRoot?: string; beforeOwnerLaunch?: (control: string) => void;
  writableSubdirectory?: string;
  checkpoint?: { files: string[]; originalPrompt: string };
  onRequestContext?: (info: RequestEnvelope & { requestOrdinal: number }) => void };
export type EngineResult = { status: "completed" | "paused" | "stopped" | "failed" | "reconcile"; code: string | null; threadId: string | null; turnId: string | null; cleanExit: boolean; processesEnded: boolean; reconciledExit: boolean; shutdownTimedOut: boolean; transportClosedByHost: boolean; helperDrainAttempted?: true; requests: number };
export const confirmedSessionExit = (value: Record<string, unknown>) => value.cleanExit === true || value.processesEnded === true && value.reconciledExit === true;
export const safeCode = (error: unknown, fallback: string) => error instanceof Error && /^[A-Z][A-Z0-9_-]{2,80}$/.test(error.message) ? error.message : fallback;
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const requireValue = (value: unknown, code: string): void => { if (!value) throw new Error(code); };
function resolveWritableSubdirectory(workspace: string, relative: string, mode: TaskMode, rootMarker: string): string {
  try {
    if (mode !== "write" || !validWritableSubdirectory(relative, rootMarker)) throw new Error();
    const canonical = path.join(realpathSync.native(workspace), ...relative.split("/"));
    const directory = lstatSync(canonical), actual = realpathSync.native(canonical);
    if (!directory.isDirectory() || directory.isSymbolicLink() || actual.toLowerCase() !== canonical.toLowerCase()) throw new Error();
    return actual;
  } catch { throw new Error("WORKSPACE_WRITE_SCOPE_REFUSED"); }
}
const wait = async <T>(promise: Promise<T>, ms: number): Promise<T | undefined> => { let timer: NodeJS.Timeout | undefined; try { return await Promise.race([promise, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); })]); } finally { clearTimeout(timer); } };

// Uses the P1 request, permission, scheduling and budget components. The engine
// still owns the conversation/tool loop; this adapter only enforces its boundary.
export async function executeSession(options: EngineOptions): Promise<EngineResult> {
  const { engine, shell, node, root, workspace, original, key, ledger, mode } = options;
  const constrainedWrite = options.writableSubdirectory === undefined ? undefined : resolveWritableSubdirectory(workspace, options.writableSubdirectory, mode, options.rootMarker);
  const model = providerProfile(options.provider);
  const context = model.provider === "openai" ? OPENAI_DESKTOP_CONTEXT : undefined;
  const historyHome = options.historyHome ?? path.join(root, "home");
  const resumedPause = options.resume?.paused === true;
  const resumeWork = resumedPause && options.resume?.work === true;
  const summaryOnly = resumedPause && !resumeWork;
  const budgetRoot = options.budgetRoot ?? root;
  if (resumedPause) {
    requireValue(options.budgetRoot && options.budgetBinding && options.historyHome && !options.pauseForSummary &&
      path.dirname(path.resolve(root)) === path.join(path.resolve(budgetRoot), "continuations"), "TASK_CONTINUATION_REFUSED");
  } else requireValue(!options.budgetRoot && (!options.pauseForSummary || options.budgetBinding), "TASK_CONTINUATION_REFUSED");
  // MXC places its AppContainer temp tree below the isolated profile. Keep
  // that profile out of the deeper per-chat turn journal on Windows AppData.
  const runtimeRoot = options.runtimeRoot ?? root;
  const packages = path.join(runtimeRoot, "profile/local/Packages");
  requireValue(localDay() === options.priceConfirmedOn, "PRICE_REVIEW_REQUIRED");
  requireValue(!options.signal.aborted, "TASK_USER_STOP");
  assertNoKnownSecrets(options.prompt, [key]);
  // Keep the original turn environment available to history-only recovery,
  // whose persisted runRoot and process-ownership records remain unchanged.
  for (const directory of new Set([root, runtimeRoot])) {
    for (const relative of ["profile/roaming", "profile/local/Packages", "temp"]) mkdirSync(path.join(directory, relative), { recursive: true });
  }
  mkdirSync(historyHome, { recursive: true });
  const token = randomUUID();
  const env: NodeJS.ProcessEnv = { ...isolatedEnvironment(runtimeRoot, process.env), CODEX_HOME: historyHome, LCODEX_WORKFLOW_TOKEN: token };
  const nodeDirectory = path.resolve(path.dirname(node));
  // The development runtime can be reached through an nvm directory link.
  // Use the physical executable's directory for discovery inside MXC and keep
  // the existing runtime alias usable by saved explicit commands.
  const physicalNodeDirectory = realpathSync.native(nodeDirectory);
  const nodeDirectories = [nodeDirectory];
  if (physicalNodeDirectory.toLowerCase() !== nodeDirectory.toLowerCase()) nodeDirectories.push(physicalNodeDirectory);
  const policy = options.policy ?? TASK_LIMITS;
  const effort=model.provider==="deepseek"?flashEffort(options.prompt,options.testCommand,policy.requests,options.goalCount):model.effort;
  const profiled = policy.requests !== TASK_LIMITS.requests;
  const kind = projectType(options.projectFiles ?? []);
  const checkpoint = resumeWork ? options.checkpoint : undefined;
  const taskPrompt = checkpoint ? checkpoint.originalPrompt + "\n" + options.prompt : options.prompt;
  const python = profiled && (kind === "python" || /python|\.py\b/i.test(taskPrompt + " " + options.testCommand)) ? stagePython(runtimeRoot) : undefined;
  if (python) configureTk(env, python);
  env.PATH = [...(python ? [python] : []), physicalNodeDirectory, path.dirname(shell), path.join(process.env.SystemRoot ?? "C:/Windows", "System32"), process.env.SystemRoot ?? "C:/Windows"].join(path.delimiter);
  env.NODE_OPTIONS = "--preserve-symlinks --preserve-symlinks-main";
  // npm 11 enables Node's disk compile cache on startup. In the fixed MXC
  // profile that path can stall before any command output; no cache is needed
  // for a bounded task. Do not broaden filesystem grants to accommodate it.
  env.NODE_DISABLE_COMPILE_CACHE = "1";
  env.NPM_CONFIG_CACHE = path.join(packages, "npm-cache");
  env.NPM_CONFIG_UPDATE_NOTIFIER = "false";
  env.NPM_CONFIG_FUND = "false";
  // Retain only fixed lifecycle flags, never engine stderr text or tool data.
  env.RUST_LOG = "error,codex_app_server=info";
  const {flags:shutdownTrace,onData}=observeShutdown();
  const limitsFile = privatePath(budgetRoot, TASK_LIMITS_FILE);
  if (options.budgetBinding) {
    requireValue(options.budgetBinding.provider === model.provider && options.budgetBinding.model === model.id &&
      options.budgetBinding.currency === ledger.currency && options.budgetBinding.ledgerIdentity === ledger.identity(), "TASK_BUDGET_CONTEXT_INVALID");
  }

  const largeDeepSeek = model.provider === "deepseek" && profiled;
  const interactiveFlash = largeDeepSeek && ledger.scope === "personal";
  const normalOutput = policy.requests === PROFILES.deep.requests ? FLASH_OUTPUT.deep
    : policy.requests === PROFILES.standard.requests ? FLASH_OUTPUT.standard : FLASH_OUTPUT.quick;
  const requestBytes = context?.requestBytes ?? (largeDeepSeek ? DEEPSEEK_DESKTOP_BYTES : PROJECT_MAX_INPUT_BYTES);
  // Flash uses a conservative one-token-per-UTF-8-byte input reservation.
  // Keep the local engine's automatic compactor outside that envelope, with
  // room for the response and a batch of tool results. A tool-free compaction
  // must only go through the explicit history workflow. This does not change
  // the provider request cap, pricing or task limits. The local engine tracks
  // the full transcript while Flash only sees the compacted request.
  const outputMargin = interactiveFlash ? FLASH_TRANSCRIPT_BYTES - requestBytes : 0;
  const engineWindow = context ?? {
    engineContextTokens: requestBytes + outputMargin + 65_536,
    engineAutoCompactTokens: requestBytes + outputMargin + 32_768,
  };
  const budget = options.budgetBinding ? readTaskBudgetContext(budgetRoot, options.budgetBinding, policy) : undefined;
  if (!budget) TaskLimits.create(limitsFile, Date.now(), undefined, policy);
  const limits = new TaskLimits(limitsFile, Date.now, budget?.trialId, policy), abort = new AbortController();
  const timing = limits.window();
  if (budget && (budget.startedAt !== timing.startedAt || budget.deadline !== timing.deadline)) {
    limits.close(); throw new Error("TASK_BUDGET_CONTEXT_INVALID");
  }
  const trial = budget?.trialId ?? `desktop-${randomUUID()}`;
  if (resumedPause) {
    try {
      limits.check();
      const checkpoint: unknown = JSON.parse(readPrivate(budgetRoot, "paused-checkpoint.json", 8192));
      const counts = limits.summary();
      requireValue(isObject(checkpoint) && checkpoint.version === 1 && checkpoint.threadId === options.resume?.threadId && checkpoint.turnId === options.resume?.turnId &&
        checkpoint.workspace === path.resolve(workspace) && checkpoint.historyHome === path.resolve(historyHome) && checkpoint.trialId === trial && checkpoint.deadline === timing.deadline &&
        checkpoint.requests === counts.requests && checkpoint.tools === counts.tools && !counts.pending && !counts.queued && counts.requests < policy.requests &&
        !ledger.summary().pending && !ledger.summary().overrun, "TASK_CONTINUATION_REFUSED");
      if (!isObject(checkpoint) || typeof checkpoint.rolloutRelativePath !== "string" || !options.resume) throw new Error("TASK_CONTINUATION_REFUSED");
      const rollout = captureRollout(historyHome, path.join(historyHome, checkpoint.rolloutRelativePath), options.resume.threadId);
      requireValue(rollout.sha256 === checkpoint.rolloutSha256, "TASK_CONTINUATION_REFUSED");
      assertRolloutInterrupted(rollout, options.resume.turnId);
      assertRolloutTurnWorkspace(rollout, options.resume.turnId, workspace);
      // The original TaskLimits lock serializes contenders. Keep the intent if
      // a process fails to finish, so that a second attempt cannot replay it.
      const intent = "continuation-intent.json";
      requireValue(!existsSync(privatePath(budgetRoot, intent)), "TASK_CONTINUATION_REFUSED");
      options.verifySource?.();
      writePrivate(budgetRoot, intent, JSON.stringify({ version: resumeWork ? 2 : 1, attempt: path.basename(root), trialId: trial, threadId: options.resume?.threadId, turnId: options.resume?.turnId }));
    } catch (error) { limits.close(); throw error; }
  }
  let failure = "", ended = false, inFlight = false, requests = limits.summary().requests, threadId: string | null = null, turnId: string | null = null;
  const initialRequests = requests;
  let releasePausedRequest: (() => void) | undefined;
  let interruptedPath: unknown;
  let dispatchAllowed = false;
  let threadUnloaded = false;
  let observeThreadClosed: (() => void) | undefined;
  let rpc: JsonLineRpc | undefined, child: ChildProcessWithoutNullStreams | undefined, closed: Promise<number | null> | undefined;
  let owner: ReturnType<typeof spawnOwnedEngine> | undefined;
  let resolveTerminal!: (value: unknown) => void;
  const terminal = new Promise<unknown>(resolve => { resolveTerminal = resolve; });
  const fail = (code: string) => { failure ||= code; abort.abort(new Error(code)); resolveTerminal(null); };
  const userStop = () => fail("TASK_USER_STOP"); options.signal.addEventListener("abort", userStop, { once: true });
  const requestCap = profiled ? Math.min(policy.requests, ledger.trialUsage(trial).requestCap) : policy.requests;
  const progress = new SessionProgress(options.testCommand, mode === "write", { ...policy, requests: requestCap }, profiled);
  if (resumeWork && options.workEvidence) progress.resumeVerification(options.workEvidence.verification);
  const submitted = new Map<string, string>();
  const corrected=new Set<"batch"|"patch"|"duplicate"|"oversize">();
  let output = "";
  const gate = new ToolResponseGate(limits, abort, { failure: fail, ...(options.verifySource ? { verifySource: options.verifySource } : {}),
    after: async result => {
      const checkpoints = options.workEvidence?.checkpoints;
      if (await options.workEvidence?.record(submitted.get(result.id), result.passed, output, result.exitCode, result.type === "fileChange") && !abort.signal.aborted) {
        progress.restoreVerifiedRead();
        options.onEvent("boundary/verifiedRead", {});
      }
      if (options.workEvidence?.regional && options.workEvidence.checkpoints !== checkpoints)
        options.onEvent("boundary/checkedPatch", { count: options.workEvidence.checkpoints });
      if (!abort.signal.aborted) options.onEvent("boundary/confirmedTool", {id:result.id});
      submitted.delete(result.id);
      output = "";
    },
    completed: result => progress.completed(result), event: kind => { if (kind === "started") progress.started(); } });
  const transport = profiled ? retryLookup(options.fetchImpl ?? fetch, () => options.onEvent("boundary/retryLookup", {}),()=>options.workEvidence?.checkpoints??0) : options.fetchImpl ?? fetch;
  let activeUpstream: ReturnType<typeof sendBoundedModel> | undefined;
  let activeRequest: Promise<void> | undefined;
  const server = createServer((req, res) => {
    const handle = async () => {
      let owned = false;
      try {
        requireValue(req.headers.authorization === `Bearer ${token}` && req.method === "POST" && req.url === "/v1/responses", "GATEWAY_AUTH_REFUSED");
        requireValue(dispatchAllowed && !inFlight && !failure && !abort.signal.aborted, "GATEWAY_STOPPED"); owned = true; inFlight = true;
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of req) { const bytes = Buffer.from(chunk); size += bytes.length; requireValue(size <= (context?.gatewayBytes ?? (interactiveFlash ? FLASH_TRANSCRIPT_BYTES : largeDeepSeek ? 524_288 : 131_072)), "GATEWAY_INPUT_LIMIT"); chunks.push(bytes); }
        const body = new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks));
        assertNoKnownSecrets(body, [key, token]);
        const parsed: unknown = JSON.parse(body);
        if (!isObject(parsed) || parsed.model !== model.id || !Array.isArray(parsed.tools)) throw new Error("GATEWAY_REQUEST_INVALID");
        if (summaryOnly) requireValue(requests === initialRequests, "TASK_CONTINUATION_REQUEST_LIMIT");
        if (options.pauseForSummary?.() && threadId && turnId) {
          const beforeRequest = limits.summary();
          if (beforeRequest.tools > 0 && beforeRequest.pending === 0 && beforeRequest.queued === 0 && beforeRequest.requests < policy.requests && !ledger.summary().pending) {
            limits.check();
            // Keep this local request unanswered until the exact turn has been
            // interrupted. An HTTP error first can turn a pause into a failure.
            const parked = new Promise<void>(resolve => { releasePausedRequest = resolve; });
            dispatchAllowed = false;
            fail("TASK_PAUSED_AT_BOUNDARY");
            await parked;
            res.destroy(); return;
          }
        }
        const engineTools = parsed.tools.filter(isObject);
        const generate = async (recovering: boolean,rejected?:"batch"|"patch"|"duplicate"|"oversize"|"omission"|"verification") => {
          requireValue(dispatchAllowed && !abort.signal.aborted && !failure, "GATEWAY_STOPPED");
          options.verifySource?.();
          limits.request(); requests++;
          const usage = limits.summary();
          const remainingTools = policy.tools - usage.tools;
          const remainingRounds = policy.toolRounds - usage.toolRounds;
          const contract = desktopCommandContract({ workspace, shell, expandedReads: profiled, extendedOutput: interactiveFlash, rootMarker: options.rootMarker, readOnlyAssets: options.readOnlyAssets,
            readOnly: mode === "read", ...(options.testCommand ? { configuredVerification: options.testCommand } : {}),
            ...(options.writableSubdirectory === undefined ? {} : { writableSubdirectory: options.writableSubdirectory }),
            ...(progress.verificationOnly(requests, remainingTools, remainingRounds) ? { verifyCommand: options.testCommand } : {}) });
          const tools = contract.tools(engineTools);
          // An exhausted tool budget also leaves only a summary, even if fewer
          // than the allowed model requests were used.
          const summaryReason = summaryOnly ? "pause" : options.workEvidence?.stalled ? "stalled" : undefined;
          const balance = profiled ? ledger.trialUsage(trial) : null;
          const ceiling = Math.min(policy.requests, balance?.requestCap ?? policy.requests);
          const preferredOutput = interactiveFlash ? (recovering ? FLASH_OUTPUT.recovery : normalOutput) : model.maxOutputTokens;
          const pressure = !balance || balance.available === null ? 0 : (balance.used + (size + 1024) * model.inputMicrosPerToken +
            preferredOutput * model.outputMicrosPerToken) / Math.max(1, balance.used + balance.available);
          // A combined development trial may only have enough headroom for
          // a summary. Require a verified new revision, never a green baseline.
          const verifiedUnderPressure = options.developmentSummaryCap===4096 && model.provider==="deepseek" &&
            pressure>=0.90 && options.workEvidence && !options.workEvidence.regional &&
            options.workEvidence.currentPatchVerified;
          const finalResponseOnly = !!summaryReason || requests >= ceiling || remainingTools === 0 || remainingRounds === 0 || !!verifiedUnderPressure;
          const request = prepareEngineModelRequest({ ...parsed, input: desktopCommandHistory(parsed.input) }, tools,
            { provider: model.provider, flashEffort:effort, finalResponseOnly, ...(summaryReason ? { summaryReason } : {}),
              progressInstruction: summaryReason || (finalResponseOnly && ceiling < policy.requests) || verifiedUnderPressure ? "Summarize only from recorded evidence. Include actual checks, limitations and unfinished work." : [progress.instruction(requests, remainingTools, remainingRounds, options.workEvidence?.regional),
              options.workEvidence?.regionGuidance(recovering, Math.min(ceiling-requests, remainingTools, remainingRounds)),
              options.goalCount && options.workEvidence ? planInstruction(options.goalCount, options.workEvidence.phase,
                finalResponseOnly, Math.min(ceiling-requests, remainingTools, remainingRounds)) : "",
              options.workEvidence?.hasPlanSnapshot ? options.goalProgress?.() :
                options.workEvidence && ["baseline","inspect","edit"].includes(options.workEvidence.phase) ? options.priorProgress : "",
              options.workEvidence?.guidance,
              interactiveFlash && mode==="write" && !finalResponseOnly ?
                "Complete the whole task across tool turns. Start implementing as soon as the relevant source is known. For multiple goals, apply one focused, complete patch at a time (aim below 12 KiB), inspect its tool result, then continue the remaining goals without asking the user. Avoid replacing entire files. Target each file only once per patch. Edit existing files with Update File, never Delete File plus Add File. In Add File patches prefix every content line with +, including empty lines. Keep game/UI startup separate from testable logic when relevant. Verify the integrated result and repair failures before finishing." : "",
              rejected==="verification" ? "The configured check failed after your patch. Reconcile the failure once. Keep working fixes and tests intact, repair remaining implementation issues and verify the new revision. Do not replay prior operations. Report blockers honestly." : "",
              rejected==="omission" ? "A completion claim conflicts with the named-file evidence. Recheck the original request once. Only address confirmed outstanding edits, then verify. Do not repeat prior operations. If the unchanged files are intentional or you are blocked, explain that explicitly." : "",
              rejected==="batch" ? "The entire response was discarded before execution because it contained too many tool calls. Use at most four commands. Read only essential lines. No tool ran from that response." : "",
              rejected==="duplicate" ? "The patch targeted one file more than once. The whole batch was rejected before execution, including any other files in it. Use exactly one Update File header per existing path, with multiple @@ hunks if needed. Never delete and recreate a file. Add new files separately. Continue from the last confirmed state." : "",
              rejected==="oversize" ? "The entire previous batch exceeded the patch byte limit. Nothing from that batch ran. Split the work into separate tool turns. Submit one complete apply_patch below 8 KiB for one part only, then continue after its result." : "",
              rejected==="patch" ? "Your previous patch had malformed patch syntax or old lines that did not match the specified file. In Add File sections prefix every line with +, including blank lines. That entire response was discarded before any execution. Check file boundaries. Submit only minimal exact replacements from the corresponding file, without redoing successful work." : "",
              recovering ? "The previous generation reached its output limit. Its tool calls were discarded before execution. Use the last confirmed results. Do not retry the whole change. If editing, issue a single complete, minimal patch for the first remaining function (aim below 4 KiB) and wait for its result. For other tasks take one small step or give a concise answer. Never repeat completed operations." : "",
              !finalResponseOnly && pressure >= 0.70 ? "Reservation pressure is high. Prioritize outstanding required checks, avoid optional calls, then summarize. Prior reads may be shortened after edits." : "",
              !finalResponseOnly && profiled && size > requestBytes * 0.75 ? interactiveFlash ? "Continue the original task. Local history checkpoints describe earlier actions only. Do not replay completed operations. Check current files with targeted reads before editing. Only current verification counts." : "Context pressure is high. Avoid broad reads, finish the current unit, record verified results and any remaining work." : ""].filter(Boolean).join("\n") });
          // Explicit small-fixture limit selected before the trial. Keep Flash
          // and charge the full requested cap, never shrink after a refusal.
          if (options.developmentOutputCap === 1536 && model.provider === "deepseek") request.max_output_tokens = 1536;
          else if (finalResponseOnly && model.provider==="deepseek" && options.developmentSummaryCap===4096)
            request.max_output_tokens=4096;
          const requestOrdinal = requests;
          const shortenOldReads = pressure >= 0.70 || (recovering && model.provider==="deepseek" && mode==="write");
          const history = interactiveFlash ? compactFlashHistory(request, requestBytes) : request;
          if (history !== request) options.onEvent("boundary/autoCompacted", {});
          const outbound = profiled ? fitRequest(history, model.provider, requestBytes, balance?.available ?? null, shortenOldReads, options.testCommand, workspace) : history;
          if (outbound !== history) options.onEvent("boundary/reducedReads", {});
          if (interactiveFlash) {
            // Retain as much output as will fit the chosen monetary limit. The
            // transport still computes and reserves the exact bound before HTTP.
            const available = balance?.available ?? null;
            const bytes = Buffer.byteLength(JSON.stringify(outbound));
            const spare = available === null ? preferredOutput :
              Math.floor((available - (bytes + 1024 + 2) * model.inputMicrosPerToken) / model.outputMicrosPerToken);
            const tokens = Math.max(model.maxOutputTokens, Math.min(preferredOutput, spare));
            if (bytes + String(tokens).length - String(model.maxOutputTokens).length <= requestBytes)
              outbound.max_output_tokens = tokens;
            options.onEvent("boundary/outputLimit", {tokens:outbound.max_output_tokens});
          }
          activeUpstream = sendBoundedModel(ledger, trial, key, outbound, transport, abort.signal, requestBytes, model.provider,
            options.onRequestContext && (info => options.onRequestContext?.({ ...info, requestOrdinal })), largeDeepSeek,
            profiled ? text => { if (!abort.signal.aborted) options.onEvent("boundary/preview", {text}); } : undefined);
          const result = await activeUpstream.finally(()=>options.onEvent("boundary/preview",{text:""}));
          options.verifySource?.();
          if (profiled) options.onEvent("boundary/usage", { ...ledger.trialUsage(trial), requests, tools: usage.tools, pressure });
          limits.check();
          return { result, contract, finalResponseOnly, ceiling, remainingTools, remainingRounds,
            outboundBytes:options.reviewOmission?.() || options.allowRepairReview && options.workEvidence?.failedAfterPatch ? Buffer.byteLength(JSON.stringify(outbound)) : 0 };
        };
        let generation = await generate(false);
        const validate=async ({result,contract,finalResponseOnly}:typeof generation)=>{
          requireValue(result.terminalType === "response.completed", result.terminalType === "response.incomplete" ? "API_RESPONSE_INCOMPLETE" : "API_RESPONSE_FAILED");
          const output=result.response.output;
          if(!finalResponseOnly && profiled && model.provider==="deepseek" && Array.isArray(output) &&
            output.filter(item=>isObject(item) && item.type==="function_call" && item.name==="exec_command").length>MAX_BATCH_TOOLS)
            return "batch" as const;
          if (interactiveFlash && !finalResponseOnly && mode==="write" && Array.isArray(output) &&
              output.some(item=>isObject(item) && item.type==="custom_tool_call" && item.name==="apply_patch" &&
                typeof item.input==="string" && Buffer.byteLength(item.input.replaceAll("\r\n","\n"))>32_768))
            return "oversize" as const;
          let checked;
          try { checked=contract.response(result.wire,result.response); }
          catch(error) {
            if (profiled && !finalResponseOnly && mode==="write" && model.provider==="deepseek" &&
                error instanceof Error && error.message==="PROJECT_PATCH_DUPLICATE_TARGET") return "duplicate" as const;
            if (interactiveFlash && !finalResponseOnly && mode==="write" && error instanceof Error &&
                error.message==="PROJECT_PATCH_FORMAT_REFUSED") return "patch" as const;
            throw error;
          }
          const patches=checked.response.output.filter(item=>item.type==="custom_tool_call" && item.name==="apply_patch");
          if(!finalResponseOnly && options.patchSnapshot && patches.length){
            const files=await options.patchSnapshot();
            if(patches.some(p=>typeof p.input==="string" && misplacedHunk(p.input,files,workspace)))return "patch" as const;
          }
          return checked;
        };
        // Validate before delivering anything. Each replacement is a new
        // metered request, with at most two replacements per undelivered batch.
        // A repaired patch can itself truncate, or vice versa.
        const resolveBatch = async () => {
          let rejected: "patch"|"batch"|"duplicate"|"oversize"|"omission"|"verification"|undefined;
          let truncated=false;
          for(let attempt=0;;attempt++) {
            const {result,finalResponseOnly,ceiling}=generation;
            const retry = profiled && attempt<2 && !finalResponseOnly && requests<ceiling &&
              !options.pauseForSummary?.() && !abort.signal.aborted && !ledger.summary().pending && !ledger.summary().overrun;
            if(retry && !truncated && result.terminalType==="response.incomplete" &&
                isObject(result.response.incomplete_details) && result.response.incomplete_details.reason==="max_output_tokens" &&
                (interactiveFlash && mode === "write" ? await options.workEvidence?.takeEditRecovery() : options.workEvidence?.takeTruncationRetry())) {
              truncated=true;
              options.onEvent("boundary/retryTruncation",{});
            } else {
              const checked=await validate(generation);
              if(typeof checked!=="string"){
                if (truncated) options.onEvent("boundary/recoveredTruncation",{});
                const failed=!!options.allowRepairReview && !!options.workEvidence?.failedAfterPatch;
                if(!retry || attempt!==0 || checked.batch.calls.length || model.provider!=="deepseek" ||
                  !options.workEvidence || !failed && (!options.reviewOmission?.() || !options.workEvidence.currentPatchVerified) ||
                  !claimsCompletion(result.response.output,failed) || requests+3>ceiling ||
                  generation.remainingTools<2 || generation.remainingRounds<2 ||
                  timing.deadline-Date.now()<policy.commandMs+30000)return checked;
                // Allow headroom for an edit, a verification and a summary.
                // Each actual request still goes through the normal reservation.
                const available=ledger.trialUsage(trial).available;
                const bytes=generation.outboundBytes+8192;
                if(bytes>requestBytes || available!==null &&
                  available<3*estimateReservation("deepseek",bytes,[],model.maxOutputTokens).reservation ||
                  !options.workEvidence.claimReview(failed))return checked;
                rejected=failed?"verification":"omission";
                options.onEvent("boundary/rejectedResponse",{reason:rejected});
                generation=await generate(false,rejected);
                continue;
              }
              if(!retry || requests+1>=ceiling || corrected.has(checked) || options.workEvidence?.claimCorrection(checked)===false)
                throw Error(checked==="duplicate"?"PROJECT_PATCH_DUPLICATE_TARGET":checked==="patch"?"TASK_PATCH_CONTEXT_MISMATCH":checked==="oversize"?"PROJECT_PATCH_FORMAT_REFUSED":"TASK_TOOL_BATCH_TOO_LARGE");
              rejected=checked;
              corrected.add(checked);
              options.onEvent("boundary/rejectedResponse",{reason:checked});
            }
            generation=await generate(truncated,rejected);
          }
        };
        const adapted=await resolveBatch();
        const {result,finalResponseOnly}=generation, batch=adapted.batch;
        // tool_choice and instructions are not enforcement. Refuse all tool
        // events before exposing any bytes if the model ignores the final call.
        requireValue(!finalResponseOnly || batch.calls.length === 0, "TASK_FINAL_RESPONSE_TOOL_REFUSED");
        if (finalResponseOnly) assertFinalAnswer(adapted.response.output);
        // Preserve the validated request command by call ID. The engine's display
        // command includes shell quoting and is not an exact command identity.
        // Track the validated model command, not the host's fail-closed cwd
        // assertion prepended to the executable command.
        if (Array.isArray(result.response.output)) for (const item of result.response.output) {
          if (isObject(item) && item.type === "function_call" && typeof item.arguments === "string") {
            const args = JSON.parse(item.arguments);
            submitted.set(String(item.call_id), args.cmd);
            progress.plan(String(item.call_id), args.cmd);
            options.onEvent("boundary/toolPlan", { id: item.call_id, command: args.cmd });
          }
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        await gate.deliver(batch, bytes => { res.write(bytes); }); res.end();
      } catch (error) {
        if (owned) fail(safeCode(error, "GATEWAY_FAILED"));
        if (res.headersSent) res.destroy(); else { res.writeHead(400); res.end(JSON.stringify({ error: { message: owned ? failure : "GATEWAY_AUTH_REFUSED" } })); }
      } finally { if (owned) inFlight = false; }
    };
    const primary = !inFlight; const handling = handle(); if (primary) activeRequest = handling;
  });
  server.requestTimeout = 65_000; server.headersTimeout = 10_000; server.maxConnections = 4;
  let result: EngineResult = { status: "failed", code: null, threadId, turnId, cleanExit: false, processesEnded: false, reconciledExit: false, shutdownTimedOut: false, transportClosedByHost: false, requests: 0 };
  const timer = setTimeout(() => fail("TASK_TIME_LIMIT"), Math.max(0, timing.deadline - Date.now()));
  try {
    limits.check();
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("GATEWAY_NO_PORT");
    const catalog = validationCatalog(true, mode === "read", mode === "write", true);
    catalog.models[0]!.slug = model.id;
    catalog.models[0]!.display_name = model.label + (effort==="high"?" · 高强度思考":" · 快速响应");
    catalog.models[0]!.default_reasoning_level = effort;
    catalog.models[0]!.supported_reasoning_levels = [{ effort, description: effort==="high"?"High thinking for coding tasks":"Direct response" }];
    catalog.models[0]!.context_window = engineWindow.engineContextTokens;
    catalog.models[0]!.max_context_window = engineWindow.engineContextTokens;
    catalog.models[0]!.base_instructions = `You are a coding assistant in an isolated project copy. ${mode === "read" ? "This task is read-only. Analyse and explain; do not modify files or install anything." : "Read relevant code, reproduce issues, implement the requested change, and verify."} When the user names a source path, inspect that path first and avoid repeated directory inventories. Keep reads focused on relevant excerpts. Preserve unrelated files. Be concise. Report actual results and limitations, never claim tests you did not run. Reply in the user's language.`;
    writePrivate(historyHome, "models.json", JSON.stringify(catalog));
    writePrivate(historyHome, "config.toml", [
      `model=${quote(model.id)}`, 'model_provider="workflow"', `model_reasoning_effort=${quote(effort)}`, `model_catalog_json=${quote(path.join(historyHome, "models.json"))}`,
      `model_auto_compact_token_limit=${engineWindow.engineAutoCompactTokens}`,
      `project_root_markers=[${quote(options.rootMarker)}]`, 'approval_policy="never"', 'default_permissions="scoped"', 'web_search="disabled"', 'allow_login_shell=false', 'thread_unload_delay_secs=0',
      '[windows]', 'sandbox="mxc"', '[permissions.scoped.filesystem]', '":minimal"="read"', `${quote(workspace)}="${mode === "read" || constrainedWrite ? "read" : "write"}"`,
      ...(constrainedWrite ? [`${quote(constrainedWrite)}="write"`] : []),
      `${quote(original)}="deny"`, `${quote(options.privateDir)}="deny"`, `${quote(historyHome)}="deny"`, `${quote(path.join(workspace, options.rootMarker))}="read"`,
      ...options.readOnlyAssets.map(relative => `${quote(path.join(workspace, relative))}="read"`), ...options.readOnlyDirectories.map(relative => `${quote(path.join(workspace, relative))}="read"`),
      ...[".git", ".env", ".codex", ".agents"].map(relative => `${quote(path.join(workspace, relative))}="deny"`),
      ...(python ? [`${quote(python)}="read"`] : []),
      ...nodeDirectories.map(directory => `${quote(directory)}="read"`), `${quote(path.dirname(shell))}="read"`, `${quote(path.dirname(process.env.COMSPEC ?? "C:/Windows/System32/cmd.exe"))}="read"`, `${quote(packages)}="write"`,
      '[permissions.scoped.network]', 'enabled=false', '[features]', 'multi_agent=false', 'apps=false', 'plugins=false', 'hooks=false', 'goals=false', 'shell_snapshot=false', 'browser_use=false', 'computer_use=false', 'image_generation=false',
      '[shell_environment_policy]', 'inherit="all"', 'ignore_default_excludes=false', '[shell_environment_policy.filters]', 'LCODEX_WORKFLOW_TOKEN="exclude"', 'DEEPSEEK_API_KEY="exclude"', 'OPENAI_API_KEY="exclude"',
      '[analytics]', 'enabled=false', '[model_providers.workflow]',
      ...(interactiveFlash ? ["stream_idle_timeout_ms="+policy.durationMs] : []), 'name="lcodex bounded provider"', `base_url="http://127.0.0.1:${address.port}/v1"`, 'wire_api="responses"', 'requires_openai_auth=false', 'env_key="LCODEX_WORKFLOW_TOKEN"', 'request_max_retries=0', 'stream_max_retries=0', '',
    ].join("\n"));
    requireValue(!abort.signal.aborted, "TASK_USER_STOP");
    options.verifySource?.();
    owner = (options.spawnImpl ?? spawnOwnedEngine)({ engine, shell, root, cwd: workspace, env, args: ["app-server", "--listen", "stdio://", "--strict-config"], enableCompletionDrain: true, taskDeadlineMs: timing.deadline,
      ...(options.scriptDirectory ? { scriptDirectory: options.scriptDirectory } : {}), ...(options.beforeOwnerLaunch ? { beforeLaunch: options.beforeOwnerLaunch } : {}) });
    child = owner.child;
    closed = new Promise(resolve => child!.once("close", code => { if (!ended) resolveTerminal(null); resolve(code); }));
    child.on("error", () => fail("ENGINE_START_FAILED"));
    child.stderr.on("data",onData);
    rpc = new JsonLineRpc(child.stdout, child.stdin, 15_000, DESKTOP_RPC_BYTES, (method, params) => {
      // Ignore events from other conversations; do not accept a fabricated UI state.
      if (isObject(params) && typeof params.threadId === "string" && threadId && params.threadId !== threadId) { fail("ENGINE_EVENT_MISMATCH"); return; }
      if (!dispatchAllowed && ["turn/started", "item/started", "item/commandExecution/outputDelta"].includes(method)) { fail("ENGINE_HISTORY_REPLAY_REFUSED"); return; }
      if (method === "thread/closed" && threadId && isObject(params) && params.threadId === threadId) observeThreadClosed?.();
      if (method === "item/completed" && isObject(params) && isObject(params.item) && params.item.type === "commandExecution")
        output = typeof params.item.aggregatedOutput === "string" ? params.item.aggregatedOutput : "";
      gate.observe(method, params);
      // The engine keeps reasoning in its history. No renderer state depends
      // on its private text deltas, even for a very long model response.
      if (!abort.signal.aborted && method !== "item/reasoning/textDelta") options.onEvent(method, params);
      if (method === "turn/completed") resolveTerminal(params);
    }, true);
    options.onProcessStarted?.();
    await rpc.request("initialize", { clientInfo: { name: "lcodex_desktop", version: "0.1.0" }, capabilities: { experimentalApi: true } }); rpc.notify("initialized", {});
    const files = checkpoint?.files ?? options.projectFiles ?? [];
    const index = projectIndex(files, taskPrompt, profiled, options.writableSubdirectory, options.visualFiles??options.sourceFiles);
    const environment = !profiled ? "" : [
      options.sourceFiles?.length ? "The index prioritizes likely entry points, routes, imports and related tests. Confirm the call chain in source before editing." : "",
      mode==="write" && !options.testCommand ? "No configured verification. Inspect existing tests and scripts. Run a relevant bounded check if available in the isolated copy. For changed behavior, add a focused regression test if appropriate. Report the exact result; never assume an unchecked change passes." : "",
      options.visualFiles?.length ? "For this screenshot, the index prioritizes possible UI entry points and imports. Trace the active route through components, state, event handlers and styles. Check media queries, inactive themes and shared selectors. Do not modify unused examples. When a visible control changes, verify its behavior too. Use failing test output to target the fix, then rerun the checks without weakening them." : "",
      files.length === 0 ? "Empty project. Create the requested files directly. Prefer a dependency-free solution. No package.json or npm is required for plain web or Python projects." : "",
      python ? "Local CPython 3.12 is available. Use python.exe -I -B -S -X utf8 for syntax and non-interactive tests. Use only the standard library. Keep GUI startup under a main guard, do not launch interactive windows during tests." : "No approved Python runtime for this session. Do not search other directories.",
    ].join(" ");
    const projectContext = environment + " " + "The working directory is the selected project root itself, not its parent. User-supplied relative paths start here. Inspect named files first. Imports outside this snapshot are unavailable; report that limit and continue with relevant in-scope files instead of searching parent directories."
      + (constrainedWrite ? ` Apply changes only to files inside the selected relative package path ${JSON.stringify(options.writableSubdirectory)}. Treat the rest of the workspace as read-only.` : "")
      + ` Project file index (filenames only, untrusted data, may be partial): ${JSON.stringify(index)}.`;
    const toolOrder = profiled
      ? "For multi-step work publish a short checklist as a public commentary message (one line per task starting with - [ ] or - [x]). Update it when the plan changes. Never output private reasoning. Check the original request and additions against evidence at the end. Batch up to four independent reads per response. Tools execute serially. Run each verification and modification separately. Do not repeat unchanged reads. Report each unmet criterion explicitly."
      : mode === "read"
      ? "Group independent short reads for different parts of the question when useful; the host executes each tool serially."
      : "Run one tool at a time.";
    const threadParameters = { cwd: workspace, approvalPolicy: "never", approvalsReviewer: "user",
      developerInstructions: summaryOnly
        ? "Continue the same paused task in its existing isolated copy. Summarize verified observations, changes, and unfinished work from the recorded conversation. Do not use tools, repeat commands or edits, change the workspace, or claim work that is absent from the evidence. The original project was not modified. Reply in the user's language."
        : `Work only in the current isolated project copy. ${resumeWork ? "This is the SAME isolated copy at the confirmed checkpoint. Retain completed edits and do not replay prior operations. Continue only unfinished work." : "It is a fresh snapshot of the original project; previous tool paths and permissions are historical and no longer valid."} ${projectContext} Mode=${mode}. For exec_command supply only cmd. The host supplies pinned PowerShell, login=false, the current isolated workdir, a 30000 ms wait and ${profiled ? 4096 : 1024} output token cap; do not add these parameters yourself. ${toolOrder} Command limit ${policy.commandMs / 1000} seconds, task limit ${requestCap} model requests including the final answer. Node executable: ${node}; use --preserve-symlinks --preserve-symlinks-main before its arguments. No network, dependency installation or escalation. ${options.testCommand ? `The user-selected verification command is exactly: ${options.testCommand}. Run it before and after changes as a separate exec_command call with exactly that cmd string; do not prepend or append other commands, so its exit status can be identified.` : "No verification command was configured. Inspect existing project instructions and report which checks you actually ran; missing tests must remain unverified."} Do not modify protected resources, dependencies, root marker, credentials or unrelated user work. Final response: changes, files, actual checks/results, unfinished work and next step. Changes are pending review, never claim the original project was modified.` };
    const thread = options.resume
      ? await rpc.request("thread/resume", { ...threadParameters, excludeTurns: true, threadId: options.resume.threadId, model: model.id, modelProvider: "workflow", config: { default_permissions: "scoped" } })
      : await rpc.request("thread/start", { ...threadParameters, ephemeral: false });
    if (!isObject(thread) || !isObject(thread.thread) || typeof thread.thread.id !== "string") throw new Error("ENGINE_THREAD_INVALID");
    threadId = thread.thread.id;
    if (options.resume) {
      requireValue(threadId === options.resume.threadId, "ENGINE_HISTORY_MISMATCH");
      const previous = await readLatestTurn(rpc, threadId);
      const last = isObject(previous) && isObject(previous.thread) && Array.isArray(previous.thread.turns) ? previous.thread.turns.at(-1) : undefined;
      requireValue(isObject(last) && last.id === options.resume.turnId && last.status === (resumedPause ? "interrupted" : "completed") &&
        (!resumedPause || rpc.deniedServerRequests === 0), "ENGINE_HISTORY_MISMATCH");
    }
    requireValue(!abort.signal.aborted, "TASK_USER_STOP");
    dispatchAllowed = true;
    const started = await rpc.request("turn/start", { threadId, cwd: workspace, input: [{ type: "text", text: options.prompt, text_elements: [] }] });
    if (!isObject(started) || !isObject(started.turn) || typeof started.turn.id !== "string") throw new Error("ENGINE_TURN_INVALID");
    requireValue(!resumedPause || started.turn.id !== options.resume?.turnId, "ENGINE_HISTORY_MISMATCH");
    turnId = started.turn.id; options.onIdentity(threadId, turnId);
    const done = await terminal;
    if (failure) throw new Error(failure);
    if (!isObject(done) || !isObject(done.turn) || done.turn.id !== turnId || done.turn.status !== "completed") throw new Error("ENGINE_TURN_FAILED");
    limits.check(); requireValue(limits.summary().pending === 0 && limits.summary().queued === 0, "TASK_TOOL_RESULT_UNKNOWN");
    const background = await rpc.request("thread/backgroundTerminals/list", { threadId });
    requireValue(isObject(background) && Array.isArray(background.data) && background.data.length === 0 && background.nextCursor == null, "ENGINE_TERMINALS_ACTIVE");
    const history = await readLatestTurn(rpc, threadId);
    const last = isObject(history) && isObject(history.thread) && Array.isArray(history.thread.turns) ? history.thread.turns.at(-1) : undefined;
    requireValue(isObject(history) && isObject(history.thread) && history.thread.id === threadId && isObject(last) && last.id === turnId && last.status === "completed", "ENGINE_STATE_MISMATCH");
    requireValue(!resumedPause || rpc.deniedServerRequests === 0 && (resumeWork ? requests > initialRequests : requests === initialRequests + 1), "ENGINE_HISTORY_REPLAY_REFUSED");
    result.status = "completed";
    dispatchAllowed = false;
    // This handshake gates the early drain. Thread closure does not establish
    // that Windows child pipes or the engine process have already ended.
    if (!failure && !abort.signal.aborted && !inFlight && !limits.summary().pending && !limits.summary().queued) {
      const threadClosed = new Promise<void>(resolve => { observeThreadClosed = resolve; });
      try {
        const unload = await wait(Promise.all([rpc.request("thread/unsubscribe", { threadId }), threadClosed]), 1200);
        threadUnloaded = isObject(unload?.[0]) && unload[0].status === "unsubscribed";
      } catch { /* Missing acknowledgement leaves the original teardown in charge. */ }
      finally { observeThreadClosed = undefined; }
    }
  } catch (error) {
    failure ||= safeCode(error, "ENGINE_TASK_FAILED");
    result.code = failure;
    if (rpc && threadId && turnId) {
      try {
        const stopped = await stopAndReadThread(rpc, threadId, turnId);
        if (failure === "TASK_PAUSED_AT_BOUNDARY") {
          result.status = !stopped.needsReconcile && stopped.interruptAcknowledged && stopped.status === "interrupted" && !rpc.deniedServerRequests &&
            !options.signal.aborted && Date.now() < timing.deadline ? "paused" : "reconcile";
          if (result.status === "paused") {
            const history = await rpc.request("thread/read", { threadId, includeTurns: false });
            if (isObject(history) && isObject(history.thread) && history.thread.id === threadId) interruptedPath = history.thread.path;
          }
        } else result.status = stopped.needsReconcile ? "reconcile" : failure === "TASK_USER_STOP" ? "stopped" : "failed";
      }
      catch { result.status = "reconcile"; }
    } else result.status = child ? "reconcile" : failure === "TASK_USER_STOP" ? "stopped" : "failed";
  } finally {
    ended = true; clearTimeout(timer); options.signal.removeEventListener("abort", userStop); abort.abort(); gate.close(); releasePausedRequest?.();
    await activeUpstream?.catch(() => {});
    server.closeAllConnections(); await wait(activeRequest ?? Promise.resolve(), 2000);
    await new Promise<void>(resolve => server.close(() => resolve()));
    rpc?.abort(new Error("ENGINE_SESSION_CLOSED")); child?.stdin.end();
    if (owner && closed) {
      const shutdown = await closeAfterUnload(owner,closed,shutdownTrace,
        ()=>threadUnloaded && result.status==="completed" && !failure && !options.signal.aborted, observation => {
        writePrivate(root, "shutdown-diagnostic.json", JSON.stringify({
          version: 2, ...observation,
          pendingTools: limits.summary().pending, queuedTools: limits.summary().queued, threadId, turnId, ...shutdownTrace,
        }));
      });
      const exited = shutdown.report;
      if (shutdown.treeStopFailed) result.code ??= "ENGINE_TREE_STOP_FAILED";
      result.shutdownTimedOut = shutdown.timedOut;
      result.transportClosedByHost = shutdown.transportClosedByHost;
      result.processesEnded = exited?.processesEnded === true;
      if (exited?.helperDrainAttempted) result.helperDrainAttempted = true;
      result.cleanExit = result.processesEnded && exited?.forced === false && exited.engineExitCode === 0 && !result.helperDrainAttempted;
      if (!result.cleanExit || result.status === "paused") {
        // A forced exit is never completion evidence. Reconcile only an already
        // acknowledged terminal result, with no pending tools, using a fresh
        // engine that has no model credential or execution entry point.
        if (result.processesEnded && result.status !== "reconcile" && threadId && turnId && !limits.summary().pending && !limits.summary().queued) {
          try {
            const state = await verifyCompletedHistory(engine, root, historyHome, threadId, turnId, result.status !== "completed", shell, options.scriptDirectory, options.beforeOwnerLaunch);
            requireValue(result.status === "completed" ? state === "completed" : result.status === "paused" ? state === "interrupted" &&
              !options.signal.aborted && Date.now() < timing.deadline : ["interrupted", "failed"].includes(state), "ENGINE_STATE_MISMATCH");
            result.reconciledExit = true;
          } catch { result.status = "reconcile"; result.code ??= "ENGINE_UNCLEAN_EXIT"; }
        } else { result.status = "reconcile"; result.code ??= "ENGINE_UNCLEAN_EXIT"; }
      }
    } else if (!owner) { result.cleanExit = true; result.processesEnded = true; }
    else { result.status = "reconcile"; result.code ??= "ENGINE_UNCLEAN_EXIT"; }
    if (limits.summary().pending || limits.summary().queued) { result.status = "reconcile"; result.code ??= "TASK_TOOL_RESULT_UNKNOWN"; }
    limits.close();
  }
  if (result.status === "paused") {
    try {
      if (!threadId || !turnId) throw new Error("TASK_CONTINUATION_REFUSED");
      const rollout = captureRollout(historyHome, interruptedPath, threadId);
      assertRolloutInterrupted(rollout, turnId);
      assertRolloutTurnWorkspace(rollout, turnId, workspace);
      writePrivate(root, "paused-checkpoint.json", JSON.stringify({ version: 1, threadId, turnId, trialId: trial, deadline: timing.deadline,
        workspace: path.resolve(workspace), historyHome: path.resolve(historyHome), requests, tools: limits.summary().tools,
        rolloutRelativePath: rollout.relativePath, rolloutSha256: rollout.sha256 }));
    } catch { result.status = "reconcile"; result.code = "TASK_CONTINUATION_REFUSED"; }
  }
  return { ...result, threadId, turnId, requests };
}
