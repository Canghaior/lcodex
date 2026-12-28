import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { privatePath, readPrivate, writePrivate } from "../../../validation/private-files.js";
import { inspectApplyJournal } from "../../../validation/apply-journal.js";
import { readOwnedEngineExit } from "../../../validation/owned-engine.js";
import type { Chat } from "../../shared/contracts.js";
import { assertRegisteredTaskOwnerEnded, readContinuationTail } from "../engine/continuation-tail.js";

type Deletion = { version: 1; chatId: string; projectId: string; pictures?: string[]; entries: { relative: string; quarantine: string }[] };
const uuid = /^[a-f0-9-]{36}$/;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
function directory(root: string, relative: string) {
  const base = path.resolve(root), target = path.resolve(base, relative), inside = path.relative(base, target);
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside) || !same(realpathSync(base), base)) throw new Error("CHAT_DELETE_PATH_REFUSED");
  let current = base;
  for (const part of inside.split(path.sep)) {
    current = path.join(current, part);
    if (!existsSync(current)) break;
    const info = lstatSync(current);
    if (!info.isDirectory() || info.isSymbolicLink() || !same(realpathSync(current), current)) throw new Error("CHAT_DELETE_LINK_REFUSED");
  }
  return target;
}
function inspectTree(root: string) {
  for (const name of readdirSync(root)) {
    const file = path.join(root, name), info = lstatSync(file);
    if (info.isSymbolicLink() || !same(realpathSync(file), file)) throw new Error("CHAT_DELETE_LINK_REFUSED");
    if (info.isDirectory()) inspectTree(file);
    else if (!info.isFile() || info.nlink !== 1) throw new Error("CHAT_DELETE_TYPE_REFUSED");
  }
}

function completedAfterHelperDrain(runRoot: string, taskDirectory: string, outcome: Record<string, unknown>): boolean {
  if (outcome.status !== "completed" || outcome.code !== null || outcome.reconciledExit !== true || outcome.shutdownTimedOut !== false ||
    outcome.helperDrainAttempted !== true || typeof outcome.threadId !== "string" || !uuid.test(outcome.threadId) ||
    typeof outcome.turnId !== "string" || !uuid.test(outcome.turnId)) return false;
  try {
    // The current pointer can name the read-only history verifier. The original
    // executable session is separately identified by its protected drain marker.
    const sessions = readdirSync(runRoot).filter(name => /^owner-[a-f0-9-]{36}$/.test(name)).filter(name => {
      const control = path.join(runRoot, name), request = JSON.parse(readPrivate(control, "request.json", 8192));
      return request?.completionFile === path.join(control, "completed-session");
    });
    if (sessions.length !== 1) return false;
    const control = path.join(runRoot, sessions[0]!), request = JSON.parse(readPrivate(control, "request.json", 8192));
    const result = readOwnedEngineExit(control);
    return typeof request.cwd === "string" && same(request.cwd, path.join(taskDirectory, "workspace")) &&
      request.resultFile === path.join(control, "result.json") && request.stopFile === path.join(control, "stop") &&
      readPrivate(control, "completed-session", 0) === "" && result?.helperDrainAttempted === true &&
      result.forced === false && result.engineExitCode === 0;
  } catch { return false; }
}

export function prepareChatDeletion(root: string, chat: Chat): string {
  if (!uuid.test(chat.id) || !uuid.test(chat.projectId)) throw new Error("CHAT_DELETE_REFUSED");
  const record = `deletions/${chat.id}.json`;
  if (existsSync(path.join(root, record))) { if (readDeletion(root, chat.id).projectId !== chat.projectId) throw new Error("CHAT_DELETE_OWNERSHIP_CHANGED"); return record; }
  if (!["idle", "ended", "stopped", "failed"].includes(chat.execution) || chat.changes.some(change => ["pending", "needs-reconcile"].includes(change.status))) throw new Error("CHAT_DELETE_REFUSED");
  const relatives = new Set<string>(), taskRoot = directory(root, `tasks/${chat.id}`);
  if (existsSync(taskRoot)) {
    inspectTree(taskRoot);
    const turnsRoot = directory(root, `tasks/${chat.id}/turns`);
    const records = existsSync(turnsRoot) ? readdirSync(turnsRoot).map(name => {
      if (!uuid.test(name)) throw new Error("CHAT_DELETE_UNKNOWN_RECORD"); return `${name}/`;
    }) : [""];
    for (const prefix of records) {
      const location = prefix ? turnsRoot : taskRoot;
      const task = JSON.parse(readPrivate(location, `${prefix}task.json`)), outcome = JSON.parse(readPrivate(location, `${prefix}outcome.json`));
      if (task.chatId !== chat.id || task.projectId !== chat.projectId) throw new Error("CHAT_DELETE_REFUSED");
      const taskId = path.basename(task.taskDirectory), relative = `reviews/${taskId}`;
      if (!uuid.test(taskId) || !same(path.resolve(task.taskDirectory), path.join(root, relative))) throw new Error("CHAT_DELETE_PATH_REFUSED");
      if (outcome.status === "paused") {
        const runRoot = path.resolve(location, prefix), identity = JSON.parse(readPrivate(location, `${prefix}identity.json`));
        if (typeof task.runRoot !== "string" || !same(path.resolve(task.runRoot), runRoot)) throw new Error("CHAT_DELETE_PATH_REFUSED");
        const continuation = readContinuationTail(runRoot, outcome, identity);
        if (!continuation) throw new Error("CHAT_DELETE_REFUSED");
        if (!(continuation.promoted && continuation.outcome.status === "completed")) {
          const abandoned = JSON.parse(readPrivate(location, `${prefix}abandoned.json`));
          if (abandoned.taskId !== taskId || abandoned.threadId !== continuation.identity.threadId || abandoned.turnId !== continuation.identity.turnId ||
            abandoned.reason !== "explicit-user-abandonment" || !["completed", "failed", "interrupted"].includes(abandoned.terminal) ||
            continuation.outcome.status === "paused" && abandoned.terminal !== "interrupted" ||
            continuation.outcome.status === "completed" && abandoned.terminal !== "completed") throw new Error("CHAT_DELETE_REFUSED");
        }
      } else {
        const needsExitCertificate = outcome.cleanExit !== true;
        let completedWithCertificate = false;
        if (needsExitCertificate) {
          const runRoot = path.resolve(location, prefix);
          if (task.version !== 2 || typeof task.runRoot !== "string" || !same(path.resolve(task.runRoot), runRoot) || outcome.processesEnded !== true) throw new Error("CHAT_DELETE_REFUSED");
          try { assertRegisteredTaskOwnerEnded(runRoot); }
          catch { throw new Error("CHAT_DELETE_REFUSED"); }
          completedWithCertificate = completedAfterHelperDrain(runRoot, task.taskDirectory, outcome);
        }
        if (needsExitCertificate && !completedWithCertificate || !["completed", "stopped", "failed"].includes(outcome.status)) {
          try {
            const abandoned = JSON.parse(readPrivate(location, `${prefix}abandoned.json`));
            if (abandoned.taskId !== taskId || abandoned.threadId !== outcome.threadId || abandoned.turnId !== outcome.turnId ||
              abandoned.reason !== "explicit-user-abandonment" || !["completed", "failed", "interrupted", "not-started"].includes(abandoned.terminal)) throw new Error();
          } catch { throw new Error("CHAT_DELETE_REFUSED"); }
        }
      }
      const reviewRoot = directory(root, relative); inspectTree(reviewRoot);
      const journal = readPrivate(reviewRoot, "private/apply.jsonl");
      if (inspectApplyJournal(journal, new Map()).length || JSON.parse(journal.trimEnd().split("\n").at(-1)!).type !== "closed") throw new Error("CHAT_DELETE_REFUSED");
      if (JSON.parse(journal.split("\n")[0]!).taskId !== taskId) throw new Error("CHAT_DELETE_UNKNOWN_RECORD");
      relatives.add(relative);
    }
    relatives.add(`tasks/${chat.id}`);
  }
  mkdirSync(directory(root, "deletions"), { recursive: true }); mkdirSync(directory(root, "trash"), { recursive: true });
  const plan: Deletion = { version: 1, chatId: chat.id, projectId: chat.projectId, entries: [...relatives].map(relative => ({ relative, quarantine: `trash/${randomUUID()}` })) };
  const pictures = chat.messages.filter(message => message.role === "assistant" && message.media?.digest).map(message => message.id);
  if (pictures.length) {
    if (pictures.some(id => !uuid.test(id))) throw Error("CHAT_DELETE_UNKNOWN_RECORD");
    plan.pictures = pictures;
  }
  writePrivate(root, record, JSON.stringify(plan)); return record;
}
function readDeletion(root: string, chatId: string): Deletion {
  if (!uuid.test(chatId)) throw new Error("CHAT_DELETE_REFUSED");
  const value = JSON.parse(readPrivate(root, `deletions/${chatId}.json`)) as Deletion;
  if (value.version !== 1 || value.chatId !== chatId || !uuid.test(value.projectId) || !Array.isArray(value.entries) || value.entries.length > 1001 ||
    value.pictures !== undefined && (!Array.isArray(value.pictures) || value.pictures.some(id => typeof id !== "string" || !uuid.test(id))) ||
    value.entries.some(entry => !(entry.relative === `tasks/${chatId}` || /^reviews\/[a-f0-9-]{36}$/.test(entry.relative)) || !/^trash\/[a-f0-9-]{36}$/.test(entry.quarantine)) ||
    new Set(value.entries.map(entry => entry.relative)).size !== value.entries.length || new Set(value.entries.map(entry => entry.quarantine)).size !== value.entries.length) throw new Error("CHAT_DELETE_RECORD_INVALID");
  return value;
}
export async function performChatDeletion(root: string, chatId: string, afterQuarantine?: () => void) {
  const plan = readDeletion(root, chatId);
  let count = 0;
  const remove = async (folder: string) => {
    for (const name of readdirSync(folder)) {
      const file = path.join(folder, name), info = lstatSync(file);
      if (info.isSymbolicLink() || !same(realpathSync(file), file)) throw new Error("CHAT_DELETE_LINK_REFUSED");
      if (info.isDirectory()) await remove(file);
      else { if (!info.isFile() || info.nlink !== 1) throw new Error("CHAT_DELETE_TYPE_REFUSED"); unlinkSync(file); }
      if (++count % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    }
    rmdirSync(folder);
  };
  for (const entry of plan.entries) {
    const source = directory(root, entry.relative), quarantine = directory(root, entry.quarantine);
    if (existsSync(source) && existsSync(quarantine)) throw new Error("CHAT_DELETE_OWNERSHIP_CHANGED");
    if (existsSync(source)) { inspectTree(source); renameSync(source, quarantine); afterQuarantine?.(); }
    if (existsSync(quarantine)) {
      directory(root, entry.quarantine); inspectTree(quarantine);
      await remove(quarantine);
    }
  }
  const chatFile = privatePath(root, `chats/${chatId}.json`);
  for (const id of plan.pictures ?? []) {
    const image = privatePath(root, "chats/" + chatId + "." + id + ".png.bin");
    if (existsSync(image)) unlinkSync(image);
  }
  if (existsSync(chatFile)) unlinkSync(chatFile);
}
export function finishChatDeletion(root: string, chatId: string) { unlinkSync(privatePath(root, `deletions/${chatId}.json`)); }
