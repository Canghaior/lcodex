import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import type { BudgetLedger } from "../../../validation/budget.js";
import { DEEPSEEK_DESKTOP_BYTES, PROJECT_MAX_INPUT_BYTES, sendBoundedModel } from "../../../validation/deepseek-request.js";
import { desktopCommandHistory } from "../../../validation/desktop-command-contract.js";
import { foldEnvironments } from "./pressure.js";
import { prepareEngineModelRequest } from "../../../validation/engine-model-request.js";
import { isolatedEnvironment } from "../../../validation/isolated-env.js";
import { assertNoKnownSecrets } from "../../../validation/outbound-data.js";
import { spawnOwnedEngine } from "../../../validation/owned-engine.js";
import { closeAfterUnload, observeShutdown } from "./engine-shutdown.js";
import { readPrivate, writePrivate } from "../../../validation/private-files.js";
import { JsonLineRpc, isObject } from "../../../validation/rpc.js";
import { prepareSerialResponse } from "../../../validation/serial-response.js";
import { assertFinalAnswer } from "../../../validation/session-progress.js";
import { TASK_LIMITS, type TaskLimits } from "../../../validation/task-limits.js";
import { stopAndReadThread } from "../../../validation/workflow-lifecycle.js";
import { OPENAI_DESKTOP_CONTEXT, providerProfile, type ProviderId } from "../../shared/providers.js";
import { localDay } from "../storage/pricing.js";
import { assertRolloutTurnWorkspace, captureRollout, verifyForkCompaction, type CompactionEvidence } from "./compaction-evidence.js";
import { verifyCompletedHistory } from "./history.js";

export type HistoryCompactionOptions = {
  engine: string; shell: string; root: string; historyHome: string; scriptDirectory?: string;
  sourceThreadId: string; sourceTurnId: string; sourceWorkspace: string; provider: ProviderId; key: string; ledger: BudgetLedger;
  signal: AbortSignal; fetchImpl?: typeof fetch; priceConfirmedOn: string; trialId: string; limits: TaskLimits;
  beforeLaunch?: (control: string) => void;
};
export type CompactedHistory = { threadId: string; turnId: string; proof: CompactionEvidence };

function requireValue(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code);
}

function latestThread(value: unknown, threadId: string, turnId: string) {
  const thread = isObject(value) && isObject(value.thread) ? value.thread : undefined;
  const turn = thread && Array.isArray(thread.turns) ? thread.turns.at(-1) : undefined;
  requireValue(thread?.id === threadId && isObject(turn) && turn.id === turnId && turn.status === "completed", "COMPACTION_HISTORY_MISMATCH");
  return { thread, turn };
}

// A returned proof is still only a candidate. The caller can publish it after
// checking that its source pointer and task are current. Failed or canceled
// forks never become the source of a later turn here.
export async function executeHistoryCompaction(options: HistoryCompactionOptions): Promise<CompactedHistory> {
  const { root, historyHome, sourceThreadId, sourceTurnId, sourceWorkspace, engine, shell, ledger, trialId, limits, signal } = options;
  const model = providerProfile(options.provider);
  const largeDeepSeek = model.provider === "deepseek" && limits.policy.requests !== TASK_LIMITS.requests;
  const context = model.provider === "openai" ? OPENAI_DESKTOP_CONTEXT : undefined;
  requireValue(localDay() === options.priceConfirmedOn, "PRICE_REVIEW_REQUIRED");
  requireValue(ledger.currency === model.currency, "BUDGET_CURRENCY_MISMATCH");
  requireValue(limits.trial() === trialId, "COMPACTION_BUDGET_MISMATCH");
  requireValue(!signal.aborted, "TASK_USER_STOP");
  limits.check();
  requireValue(limits.summary().requests < limits.policy.requests, "TASK_REQUEST_LIMIT");
  for (const directory of ["profile/roaming", "profile/local/Packages", "temp"]) mkdirSync(path.join(root, directory), { recursive: true });
  const modelOverrides: string[] = [];
  if (context) {
    // Older histories can still have the original catalog. Use an attempt-local
    // copy so the source history's configuration stays intact.
    const saved: unknown = JSON.parse(readPrivate(historyHome, "models.json", 131_072));
    requireValue(isObject(saved) && Array.isArray(saved.models) && saved.models.length === 1 && isObject(saved.models[0]) && saved.models[0].slug === model.id, "COMPACTION_HISTORY_MISMATCH");
    const modelsFile = "compaction-models.json";
    writePrivate(root, modelsFile, JSON.stringify({ models: [{ ...saved.models[0], context_window: context.engineContextTokens, max_context_window: context.engineContextTokens }] }));
    modelOverrides.push("-c", `model_catalog_json=${JSON.stringify(path.join(root, modelsFile))}`, "-c", `model_auto_compact_token_limit=${context.engineAutoCompactTokens}`);
  }
  const token = randomUUID(), abort = new AbortController();
  let failure = "", started = false, requestClaimed = false, delivered = false;
  let forkId: string | undefined, compactTurnId: string | undefined, compactItemId: string | undefined, compactItemEnded = false;
  let resolveTerminal!: (value: unknown) => void;
  const terminal = new Promise<unknown>(resolve => { resolveTerminal = resolve; });
  const fail = (code: string) => { failure ||= code; abort.abort(); resolveTerminal(undefined); };
  const stop = () => fail("TASK_USER_STOP");
  signal.addEventListener("abort", stop, { once: true });
  const timeout = setTimeout(() => fail("TASK_TIME_LIMIT"), Math.max(0, limits.window().deadline - Date.now()));

  let activeRequest: Promise<void> | undefined;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403).end(); return;
    }
    if (req.method !== "POST" || req.url !== "/v1/responses") {
      fail("COMPACTION_ROUTE_REFUSED"); res.writeHead(403).end(); return;
    }
    if (!started || failure || requestClaimed) {
      fail(started || requestClaimed ? "COMPACTION_REQUEST_LIMIT" : "COMPACTION_NOT_READY");
      res.writeHead(409).end(); return;
    }
    requestClaimed = true;
    activeRequest = (async () => {
      try {
        const chunks: Buffer[] = []; let bytes = 0;
        for await (const chunk of req) {
          const buffer = Buffer.from(chunk); bytes += buffer.byteLength;
          requireValue(bytes <= (context?.gatewayBytes ?? (largeDeepSeek ? 524_288 : 131_072)), "COMPACTION_INPUT_LIMIT"); chunks.push(buffer);
        }
        const text = new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks));
        assertNoKnownSecrets(text, [options.key, token]);
        const parsed: unknown = JSON.parse(text);
        requireValue(isObject(parsed) && parsed.model === model.id && Array.isArray(parsed.tools) && parsed.tools.length === 0, "COMPACTION_TOOLS_REFUSED");
        limits.request();
        const original = prepareEngineModelRequest({ ...parsed, input: desktopCommandHistory(parsed.input) }, [], { provider: model.provider });
        // A long thread can already require environment folding for ordinary
        // turns. The explicit compact request uses the same sandbox history.
        // Keep tool results, patches and reasoning verbatim for summarization.
        const request = largeDeepSeek ? foldEnvironments(original, sourceWorkspace) : original;
        const result = await sendBoundedModel(ledger, trialId, options.key, request, options.fetchImpl ?? fetch, abort.signal, context?.requestBytes ?? (largeDeepSeek ? DEEPSEEK_DESKTOP_BYTES : PROJECT_MAX_INPUT_BYTES), model.provider, undefined, largeDeepSeek);
        requireValue(result.terminalType === "response.completed", "COMPACTION_SUMMARY_FAILED");
        assertFinalAnswer(result.response.output);
        const refuseTool = () => { throw new Error("COMPACTION_TOOLS_REFUSED"); };
        prepareSerialResponse(result.wire, result.response, { functionCall: refuseTool, patch: refuseTool });
        limits.check(); requireValue(!abort.signal.aborted, failure || "TASK_USER_STOP");
        delivered = true;
        res.writeHead(200, { "content-type": "text/event-stream" }).end(result.wire);
      } catch (error) {
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.message) ? error.message : "COMPACTION_GATEWAY_FAILED";
        fail(code);
        if (res.headersSent) res.destroy(); else res.writeHead(400).end();
      }
    })();
  });
  server.requestTimeout = 65_000; server.headersTimeout = 10_000; server.maxConnections = 2;

  let owner: ReturnType<typeof spawnOwnedEngine> | undefined, rpc: JsonLineRpc | undefined, closed: Promise<number | null> | undefined;
  let observeForkClosed: (()=>void) | undefined;
  const {flags,onData}=observeShutdown();
  let forkUnloaded=false;
  let physical: { before: ReturnType<typeof captureRollout>; forkBefore: ReturnType<typeof captureRollout> | undefined; originalPath: unknown; forkPath: unknown } | undefined;
  let candidate: { threadId: string; turnId: string } | undefined;
  let processesEnded = true, certifiedExit = false;
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    requireValue(address && typeof address !== "string" && !failure, failure || "COMPACTION_GATEWAY_FAILED");
    owner = spawnOwnedEngine({ engine, shell, root, cwd: root, ...(options.scriptDirectory ? { scriptDirectory: options.scriptDirectory } : {}),
      ...(options.beforeLaunch ? { beforeLaunch: options.beforeLaunch } : {}),
      enableCompletionDrain:true,
      env: { ...isolatedEnvironment(root, process.env), CODEX_HOME: historyHome, LCODEX_WORKFLOW_TOKEN: token, RUST_LOG:"error,codex_app_server=info" },
      args: ["app-server", "--listen", "stdio://", "--strict-config", "-c", "thread_unload_delay_secs=0",
        "-c", `model_providers.workflow.base_url="http://127.0.0.1:${address.port}/v1"`, ...modelOverrides],
    });
    processesEnded = false;
    const child = owner.child;
    child.stderr.on("data",onData);
    closed = new Promise(resolve => child.once("close", code => { resolve(code); resolveTerminal(undefined); }));
    rpc = new JsonLineRpc(child.stdout, child.stdin, 15_000, 1_048_576, (method, params) => {
      if (!isObject(params)) return;
      if (method === "thread/closed" && forkId && params.threadId===forkId) observeForkClosed?.();
      const item = isObject(params.item) ? params.item : undefined;
      if ((method === "item/started" || method === "item/completed") && item &&
        ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "webSearch"].includes(String(item.type))) {
        fail("COMPACTION_TOOLS_REFUSED"); return;
      }
      if (!started || params.threadId !== forkId) return;
      if (method === "turn/started" && isObject(params.turn) && typeof params.turn.id === "string" && !compactTurnId) compactTurnId = params.turn.id;
      if (item?.type === "contextCompaction" && params.turnId === compactTurnId && typeof item.id === "string") {
        if (method === "item/started" && !compactItemId) compactItemId = item.id;
        if (method === "item/completed" && item.id === compactItemId) compactItemEnded = true;
      }
      if (method === "turn/completed" && isObject(params.turn) && params.turn.id === compactTurnId) resolveTerminal(params.turn);
    });
    child.once("error", () => { rpc?.abort(new Error("COMPACTION_START_FAILED")); fail("COMPACTION_START_FAILED"); });
    await rpc.request("initialize", { clientInfo: { name: "lcodex_compaction", version: "0.1.0" }, capabilities: { experimentalApi: true } }); rpc.notify("initialized", {});
    const original = latestThread(await rpc.request("thread/read", { threadId: sourceThreadId, includeTurns: true }), sourceThreadId, sourceTurnId);
    const before = captureRollout(historyHome, original.thread.path, sourceThreadId);
    // A resumed chat's thread metadata can keep the first task's workspace.
    // The exact completed turn records the current authorized snapshot instead.
    assertRolloutTurnWorkspace(before, sourceTurnId, sourceWorkspace);
    requireValue(!failure && !abort.signal.aborted, failure || "TASK_USER_STOP");
    const fork = await rpc.request("thread/fork", { threadId: sourceThreadId, lastTurnId: sourceTurnId, cwd: sourceWorkspace,
      approvalPolicy: "never", approvalsReviewer: "user", model: model.id, modelProvider: "workflow", ephemeral: false });
    requireValue(isObject(fork) && isObject(fork.thread) && typeof fork.thread.id === "string" && fork.thread.id !== sourceThreadId &&
      fork.thread.forkedFromId === sourceThreadId && typeof fork.thread.cwd === "string" &&
      path.resolve(fork.thread.cwd).toLowerCase() === path.resolve(sourceWorkspace).toLowerCase(), "COMPACTION_FORK_MISMATCH");
    forkId = fork.thread.id;
    let forkBefore: ReturnType<typeof captureRollout> | undefined;
    if (typeof fork.thread.path === "string") {
      try { forkBefore = captureRollout(historyHome, fork.thread.path, forkId); }
      catch (error) { if (!(error instanceof Error) || error.message !== "COMPACTION_ROLLOUT_MISSING") throw error; }
    }
    requireValue(!failure && !abort.signal.aborted, failure || "TASK_USER_STOP");
    started = true;
    await rpc.request("thread/compact/start", { threadId: forkId });
    const result = await terminal;
    requireValue(!failure && compactTurnId && compactItemEnded && delivered && isObject(result) && result.status === "completed", failure || "COMPACTION_NOT_CONFIRMED");
    started = false;
    const compacted = latestThread(await rpc.request("thread/read", { threadId: forkId, includeTurns: true }), forkId, compactTurnId);
    requireValue(Array.isArray(compacted.turn.items) && compacted.turn.items.some(item => isObject(item) && item.type === "contextCompaction") && rpc.deniedServerRequests === 0, "COMPACTION_NOT_CONFIRMED");
    physical = { before, forkBefore, originalPath: original.thread.path, forkPath: compacted.thread.path };
    candidate = { threadId: forkId, turnId: compactTurnId };
    // Release only the verified fork before closing stdio. A missing
    // acknowledgement still requires a clean process exit and history proof.
    if (!failure && !abort.signal.aborted) {
      const unloaded=new Promise<void>(resolve=>{observeForkClosed=resolve;});
      let timer:NodeJS.Timeout|undefined;
      try {
        const released=await Promise.race([
          Promise.all([rpc.request("thread/unsubscribe",{threadId:forkId}),unloaded]),
          new Promise<undefined>(resolve=>{timer=setTimeout(()=>resolve(undefined),1200);})
        ]);
        forkUnloaded=isObject(released?.[0]) && released[0].status==="unsubscribed";
      } catch { /* Fall back to normal shutdown without repeating compaction. */ }
      finally {clearTimeout(timer);observeForkClosed=undefined;}
      requireValue(rpc.deniedServerRequests===0,"COMPACTION_TOOLS_REFUSED");
    }
  } catch (error) {
    const code = error instanceof Error && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.message) ? error.message : "COMPACTION_FAILED";
    fail(code);
    if (rpc && forkId && compactTurnId) await stopAndReadThread(rpc, forkId, compactTurnId).catch(() => {});
  } finally {
    clearTimeout(timeout); signal.removeEventListener("abort", stop); abort.abort(); started = false;
    server.closeAllConnections();
    await activeRequest;
    await new Promise<void>(resolve => server.close(() => resolve()));
    rpc?.abort(new Error("COMPACTION_CLOSED")); owner?.child.stdin.end();
    if (owner && closed) {
      const outcome = (await closeAfterUnload(owner,closed,flags,
        ()=>forkUnloaded && !!candidate && !!physical && !failure && !signal.aborted && !rpc?.deniedServerRequests,
        observation=>writePrivate(root,"compaction-shutdown.json",JSON.stringify({version:1,...observation,...flags,forkUnloaded})))).report;
      processesEnded = outcome?.processesEnded === true;
      certifiedExit = processesEnded && outcome?.forced === false && outcome.engineExitCode === 0;
    }
  }
  requireValue(processesEnded, "COMPACTION_OWNER_UNKNOWN");
  requireValue(!failure && !signal.aborted && candidate && physical && certifiedExit, failure || (signal.aborted ? "TASK_USER_STOP" : "COMPACTION_NOT_CONFIRMED"));
  requireValue(await verifyCompletedHistory(engine, root, historyHome, candidate.threadId, candidate.turnId, false, shell, options.scriptDirectory, options.beforeLaunch) === "completed", "COMPACTION_HISTORY_MISMATCH");
  const proof = verifyForkCompaction(physical.before, captureRollout(historyHome, physical.originalPath, sourceThreadId), physical.forkBefore,
    captureRollout(historyHome, physical.forkPath, candidate.threadId), candidate.turnId);
  limits.check(); requireValue(!signal.aborted, "TASK_USER_STOP");
  return { ...candidate, proof };
}
