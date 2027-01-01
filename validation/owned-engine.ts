import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isObject } from "./rpc.js";
import { privatePath, readPrivate, writePrivate } from "./private-files.js";
import { terminateOwnedProcessTree } from "./process-tree-stop.js";

export type OwnedExit = { processesEnded: true; forced: boolean; engineExitCode: number | null; helperDrainAttempted?: true };
const ownerPhases = ["engine-started", "engine-helper-drain", "engine-exited", "stop-observed", "job-empty"] as const;
type OwnerPhase = { phase: typeof ownerPhases[number]; enginePid: number; elapsedMs: number };
export function readOwnedEngineExit(control: string): OwnedExit | null {
  try {
    const value: unknown = JSON.parse(readPrivate(control, "result.json", 2048));
    if (!isObject(value) || !(value.version === 1 && value.helperDrainAttempted === undefined || value.version === 2 && value.helperDrainAttempted === true) ||
      value.processesEnded !== true || typeof value.forced !== "boolean" ||
      !(value.forced ? value.engineExitCode === null : Number.isInteger(value.engineExitCode))) return null;
    return { processesEnded: true, forced: value.forced, engineExitCode: value.engineExitCode as number | null,
      ...(value.helperDrainAttempted === true ? { helperDrainAttempted: true } : {}) };
  } catch { return null; }
}

export function spawnOwnedEngine(options: { engine: string; shell: string; root: string; cwd: string; env: NodeJS.ProcessEnv; args: string[]; scriptDirectory?: string; enableCompletionDrain?: boolean; taskDeadlineMs?: number; beforeLaunch?: (control: string) => void }) {
  // Non-task helpers keep their original five-minute watchdog. Sessions may
  // run to the original task deadline, with a short interval for teardown.
  const remaining = options.taskDeadlineMs === undefined ? undefined : options.taskDeadlineMs - Date.now();
  if (remaining !== undefined && (!Number.isSafeInteger(remaining) || remaining <= 0)) throw Error("TASK_TIME_LIMIT");
  const lifetimeMs = remaining === undefined ? 300_000 : Math.min(7_200_000, remaining) + 10_000;
  const control = path.join(options.root, "owner-" + randomUUID()); mkdirSync(control);
  const request = "request.json", stopFile = path.join(control, "stop"), resultFile = path.join(control, "result.json");
  const trace = "phases.jsonl";
  const completionMarker = "completed-session";
  writePrivate(control, request, JSON.stringify({ executable: options.engine, arguments: options.args, cwd: options.cwd, parentPid: process.pid, lifetimeMs, stopFile, resultFile, traceFile: path.join(control, trace),
    ...(options.enableCompletionDrain ? { completionFile: path.join(control, completionMarker) } : {}) }));
  options.beforeLaunch?.(control);
  const child = spawn(options.shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-File",
    path.join(options.scriptDirectory ?? path.resolve("validation"), "windows-process-owner.ps1"), "-RequestFile", path.join(control, request)],
    { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  return {
    child,
    stop: () => { writeFileSync(privatePath(control, "stop"), "", { flag: "a" }); },
    drainCompletedHelpers: () => {
      if (options.enableCompletionDrain) writePrivate(control, completionMarker, "");
    },
    trace: (): OwnerPhase[] => {
      const phases: OwnerPhase[] = [];
      try {
        for (const line of readPrivate(control, trace, 2048).split("\n").slice(0, 4)) {
          if (!line) break;
          const value: unknown = JSON.parse(line);
          if (!isObject(value) || !ownerPhases.includes(value.phase as OwnerPhase["phase"]) ||
            typeof value.enginePid !== "number" || !Number.isSafeInteger(value.enginePid) || value.enginePid <= 0 ||
            typeof value.elapsedMs !== "number" || !Number.isSafeInteger(value.elapsedMs) || value.elapsedMs < 0) break;
          phases.push({ phase: value.phase as OwnerPhase["phase"], enginePid: value.enginePid, elapsedMs: value.elapsedMs });
        }
      } catch { /* Observations are optional; incomplete lines are not evidence. */ }
      return phases;
    },
    result: () => readOwnedEngineExit(control),
  };
}

type OwnedEngine = ReturnType<typeof spawnOwnedEngine>;
export type TimeoutObservation = {
  ownerPid: number | null; exitCode: number | null; signalCode: string | null;
  stdinFinished: boolean; stdoutEnded: boolean; stderrEnded: boolean; ownerPhases: OwnerPhase[];
  stopRequested: boolean; stopRequestFailed: boolean; transportClosedByHost: boolean;
};

const waitClose = async (closed: Promise<number | null>, ms: number) => {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([closed, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); })]); }
  finally { clearTimeout(timer); }
};

// The owner report proves an empty Job; its exit and the client pipe close are
// separate observations. A timeout must still run cleanup if diagnostics fail.
export async function closeOwnedEngine(owner: OwnedEngine, closed: Promise<number | null>, onTimeout?: (snapshot: TimeoutObservation) => void) {
  const { child } = owner;
  let exit = await waitClose(closed, 25_000);
  let transportClosedByHost = false, treeStopFailed = false;
  const timedOut = exit === undefined;
  const disposeConfirmedTransport = () => {
    if (child.exitCode !== 0 || child.signalCode !== null || !owner.result()?.processesEnded) return false;
    transportClosedByHost = true;
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
    return true;
  };
  if (timedOut) {
    const observed = { ownerPid: child.pid ?? null, exitCode: child.exitCode, signalCode: child.signalCode,
      stdinFinished: child.stdin.writableFinished, stdoutEnded: child.stdout.readableEnded, stderrEnded: child.stderr.readableEnded };
    let stopRequested = false, stopRequestFailed = false;
    if (disposeConfirmedTransport()) exit = 0;
    else {
      try { owner.stop(); stopRequested = true; } catch { stopRequestFailed = true; }
    }
    if (exit === undefined && stopRequested) exit = await waitClose(closed, 8000);
    if (exit === undefined && disposeConfirmedTransport()) exit = 0;
    if (exit === undefined) {
      try { await terminateOwnedProcessTree(child); } catch { treeStopFailed = true; }
      exit = await waitClose(closed, 3000);
      if (exit === undefined && disposeConfirmedTransport()) exit = 0;
    }
    try { onTimeout?.({ ...observed, ownerPhases: owner.trace(), stopRequested, stopRequestFailed, transportClosedByHost }); }
    catch { /* Cleanup has run. Diagnostics must not replace its result. */ }
  }
  return { exit, report: exit === 0 ? owner.result() : null, timedOut, transportClosedByHost, treeStopFailed };
}
