import { closeSync, existsSync, fsyncSync, openSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { privatePath, readPrivate } from "../../../validation/private-files.js";
import { isObject } from "../../../validation/rpc.js";
import { TaskLimits, TASK_LIMITS, JOURNAL_BYTES } from "../../../validation/task-limits.js";
import { isProvider, providerProfile, type Currency, type ProviderId } from "../../shared/providers.js";

export const TASK_LIMITS_FILE = "limits.jsonl";
export const TASK_BUDGET_CONTEXT_FILE = "task-budget.json";

export type TaskBudgetBinding = {
  taskId: string;
  chatId: string;
  projectId: string;
  projectLockId: string;
  provider: ProviderId;
  model: string;
  currency: Currency;
  ledgerIdentity: string;
};
export type TaskBudgetContext = Readonly<TaskBudgetBinding & {
  version: 1;
  runId: string;
  trialId: string;
  startedAt: number;
  deadline: number;
}>;

const bindingKeys = ["taskId", "chatId", "projectId", "projectLockId", "provider", "model", "currency", "ledgerIdentity"] as const;
const contextKeys = [...bindingKeys, "version", "runId", "trialId", "startedAt", "deadline"];
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
function invalid(): never { throw new Error("TASK_BUDGET_CONTEXT_INVALID"); }
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key));

function checkedBinding(value: unknown, context = false): TaskBudgetBinding {
  if (!isObject(value) || !exactKeys(value, context ? contextKeys : bindingKeys) ||
    ![value.taskId, value.chatId, value.projectId].every(id => typeof id === "string" && uuid.test(id)) ||
    typeof value.projectLockId !== "string" || !digest.test(value.projectLockId) ||
    typeof value.ledgerIdentity !== "string" || !digest.test(value.ledgerIdentity) || !isProvider(value.provider)) invalid();
  const profile = providerProfile(value.provider);
  if (value.model !== profile.id || value.currency !== profile.currency) invalid();
  // The ledger identity is a coordinator-provided digest, never a path to open.
  return { taskId: String(value.taskId), chatId: String(value.chatId), projectId: String(value.projectId),
    projectLockId: value.projectLockId, provider: value.provider, model: profile.id, currency: profile.currency,
    ledgerIdentity: value.ledgerIdentity };
}

function runIdentity(root: string): string {
  if (typeof root !== "string" || !path.isAbsolute(root)) invalid();
  const runId = path.basename(path.resolve(root));
  if (!uuid.test(runId)) invalid();
  return runId;
}

function checkedStarted(value: unknown, policy: typeof TASK_LIMITS): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || !Number.isSafeInteger(Number(value) + policy.durationMs)) invalid();
  return Number(value);
}

// Only the explicit new-task path may call this. A partial creation is retained
// for reconciliation; it is never repaired by creating a new trial or counter.
export function createTaskBudgetContext(root: string, binding: TaskBudgetBinding, now = Date.now(), policy = TASK_LIMITS): TaskBudgetContext {
  const identity = checkedBinding(binding), runId = runIdentity(root), startedAt = checkedStarted(now, policy);
  const limitsFile = privatePath(root, TASK_LIMITS_FILE), contextFile = privatePath(root, TASK_BUDGET_CONTEXT_FILE);
  const lockFile = privatePath(root, `${TASK_LIMITS_FILE}.lock`);
  if ([limitsFile, contextFile, lockFile].some(file => existsSync(file))) throw new Error("TASK_BUDGET_CONTEXT_EXISTS");
  const context: TaskBudgetContext = Object.freeze({ ...identity, version: 1, runId, trialId: `desktop-${randomUUID()}`,
    startedAt, deadline: startedAt + policy.durationMs });
  TaskLimits.create(limitsFile, startedAt, context.trialId, policy);
  // Exclusive creation avoids replacing any evidence if creation is interrupted
  // or another coordinator has already claimed this run directory.
  const fd = openSync(contextFile, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(context) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  return context;
}

// This reads identity and a complete limits journal without taking or releasing
// its lock. The caller must still open TaskLimits to validate/replay its events
// and enforce pending tools, clock changes, counters and any existing halt.
export function readTaskBudgetContext(root: string, expectedBinding: TaskBudgetBinding, policy = TASK_LIMITS): TaskBudgetContext {
  const expected = checkedBinding(expectedBinding), runId = runIdentity(root);
  let value: unknown, entries: unknown[];
  try {
    const text = readPrivate(root, TASK_BUDGET_CONTEXT_FILE, 4096);
    if (!text.endsWith("\n")) invalid();
    value = JSON.parse(text) as unknown;
    const journal = readPrivate(root, TASK_LIMITS_FILE, JOURNAL_BYTES);
    if (!journal.endsWith("\n")) invalid();
    entries = journal.slice(0, -1).split("\n").map(line => JSON.parse(line) as unknown);
  } catch { invalid(); }
  const binding = checkedBinding(value, true);
  if (!isObject(value)) invalid();
  const startedAt = checkedStarted(value.startedAt, policy);
  if (value.version !== 1 || value.runId !== runId || typeof value.trialId !== "string" ||
    !value.trialId.startsWith("desktop-") || !uuid.test(value.trialId.slice("desktop-".length)) ||
    value.deadline !== startedAt + policy.durationMs) invalid();
  if (bindingKeys.some(key => binding[key] !== expected[key])) throw new Error("TASK_BUDGET_CONTEXT_MISMATCH");
  const header = entries[0];
  if (!isObject(header) || !exactKeys(header, ["version", "started", "limits", "trialId"]) || header.version !== 2 ||
    header.started !== startedAt || header.trialId !== value.trialId || JSON.stringify(header.limits) !== JSON.stringify(policy) ||
    entries.some(entry => !isObject(entry))) invalid();
  return Object.freeze({ ...binding, version: 1, runId, trialId: value.trialId, startedAt,
    deadline: startedAt + policy.durationMs });
}
