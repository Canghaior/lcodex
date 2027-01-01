import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { AppState, Chat, Project, VerificationSettings } from "../../shared/contracts.js";
import { REVIEW_CHANGE_LIMIT } from "../../shared/project-limits.js";
import { privatePath, readPrivate, writePrivate } from "../../../validation/private-files.js";
import { isObject } from "../../../validation/rpc.js";
import { readCurrentTaskOutcome } from "../engine/continuation-tail.js";
import { MEDIA_LABEL, isVision } from "../../shared/media.js";
import { readVerificationSettings, saveVerificationSettings, type StoredProject } from "./project-verification.js";

import { OPENAI_DESKTOP_CONTEXT, historicalPro, isProvider, providerProfile, type ProviderId } from "../../shared/providers.js";

type Stored = { defaultProvider?: ProviderId; version: 1 | 2; projects: StoredProject[]; chats: Chat[]; activeChatId: string | null };
const idPattern = /^[a-f0-9-]{36}$/;
function publicChat(chat:Chat):Chat {
  const safe=withoutCheckpoint(chat);
  if(!Object.hasOwn(safe,"projectMemory"))return safe;
  const copy={...safe};
  delete copy.projectMemory;
  return copy;
}
function withoutCheckpoint(chat:Chat):Chat {
  if(!chat.stats?.plan?.checkpoint)return chat;
  const plan={...chat.stats.plan};
  delete plan.checkpoint;
  return {...chat,stats:{...chat.stats,plan}};
}
const summary = (chat: Chat): Chat => ({ ...withoutCheckpoint(chat), messages: [], tools: [], changes: chat.changes.map(change => ({ ...change, before: "", after: "" })) });
function validateChat(chat: Chat) {
  if (chat?.provider !== undefined && !isProvider(chat.provider) || chat?.model !== undefined && chat.model !== providerProfile(chat.provider ?? "deepseek").id &&
    !historicalPro(chat.provider,chat.model)) throw new Error("STORAGE_MODEL_INVALID");
  if (!chat || !idPattern.test(chat.id) || !idPattern.test(chat.projectId) || typeof chat.title !== "string" || !["read", "write"].includes(chat.mode) ||
    !["idle", "running", "waiting", "paused", "stopping", "stopped", "failed", "reconcile", "ended"].includes(chat.execution) ||
    !Array.isArray(chat.messages) || !Array.isArray(chat.tools) || !Array.isArray(chat.changes) || chat.changes.length > REVIEW_CHANGE_LIMIT) throw new Error("STORAGE_INVALID");
  for (const message of chat.messages) if (message.media !== undefined) {
    const media = message.media;
    if (!idPattern.test(message.id) || message.role !== "assistant" ||
      !media || !Object.hasOwn(MEDIA_LABEL, media.mode) || !Number.isSafeInteger(media.micros) || media.micros < 0 ||
      (media.measurements !== undefined && (chat.provider === "openai" || !isVision(media.mode) ||
        typeof media.measurements !== "string" || media.measurements.length>1600 || !media.measurements.startsWith("本机测量 · "))) ||
      (isVision(media.mode) ? media.digest !== undefined : chat.provider !== "openai" || typeof media.digest !== "string" || !/^[a-f0-9]{64}$/.test(media.digest)))
      throw Error("STORAGE_INVALID");
  }
  for (const change of chat.changes) if (change.appliedHunks !== undefined) {
    const selection = change.appliedHunks;
    if (!isObject(selection) || Object.keys(selection).length !== 2 || !Number.isSafeInteger(selection.selected) || !Number.isSafeInteger(selection.total) ||
      selection.selected < 1 || selection.total < selection.selected || selection.total > 128 || change.kind !== "modify" || change.status !== "applied") throw new Error("STORAGE_INVALID");
  }
  const context = chat.requestContext;
  if (context !== undefined) {
    if (!context || typeof context.runId !== "string" || !idPattern.test(context.runId) ||
      !Number.isSafeInteger(context.requestOrdinal) || context.requestOrdinal < 1 || !Number.isSafeInteger(context.serializedBytes) || context.serializedBytes < 1 ||
      !Number.isSafeInteger(context.maxBytes) || context.maxBytes < 1) throw new Error("STORAGE_INVALID");
    const exceedsBytes = context.serializedBytes > context.maxBytes;
    const tokenUpperBound = context.estimatedInputTokenUpperBound;
    if (tokenUpperBound === undefined) {
      if (Object.keys(context).length !== 5 || context.blocked !== exceedsBytes) throw new Error("STORAGE_INVALID");
    } else {
      if (chat.provider !== "openai" || context.maxBytes !== OPENAI_DESKTOP_CONTEXT.requestBytes || context.maxInputTokens !== OPENAI_DESKTOP_CONTEXT.maxInputTokens ||
        !Number.isSafeInteger(tokenUpperBound) || tokenUpperBound < context.serializedBytes) throw new Error("STORAGE_INVALID");
      const reason = exceedsBytes ? "bytes" : tokenUpperBound > context.maxInputTokens ? "tokens" : undefined;
      if (context.blocked !== !!reason || context.blockedReason !== reason || Object.keys(context).length !== (reason ? 8 : 7)) throw new Error("STORAGE_INVALID");
    }
  }
  if (chat.historyCompacted !== undefined && chat.historyCompacted !== true) throw new Error("STORAGE_INVALID");
  if (chat.historyCompactionDeadline !== undefined && (!Number.isSafeInteger(chat.historyCompactionDeadline) || chat.historyCompactionDeadline < 0)) throw new Error("STORAGE_INVALID");
}
function recovered(chat: Chat) {
  if (["running","waiting","stopping","paused"].includes(chat.execution) && chat.stats?.confirmedTools) {
    // Last observed tool results are historical. The next operation may
    // have started before shutdown. Never restore a pass or application right.
    chat.verification="unverified";
    const plan=chat.stats.plan;
    if(plan)delete plan.next;
    if(Array.isArray(plan?.results)) plan.results=plan.results.map(s=>
      s==="checked" || s==="prechecked"?"unchecked":s==="stage"?"unobserved":s);
  }
  if (chat.execution === "paused") { chat.execution = "reconcile"; chat.error = "TASK_CONTINUATION_RECONCILE_REQUIRED"; }
  else if (["running", "waiting", "stopping"].includes(chat.execution)) { chat.execution = "reconcile"; chat.error = "TASK_RECONCILE_REQUIRED"; }
  else if (chat.changes.some(change => change.status === "pending")) { chat.execution = "reconcile"; chat.error = "REVIEW_REOPEN_REQUIRED"; }
}
export class AppStore {
  private value: Stored = { version: 2, projects: [], chats: [], activeChatId: null };
  private loaded = new Set<string>();
  private known = new Set<string>();
  private savedHashes = new Map<string, string>();
  private held = new Map<string, number>();
  private startupRecovery = new Set<string>();
  private verificationViews = new Map<string, VerificationSettings | null>();
  constructor(private readonly directory: string, private readonly appVersion = "development") {
    mkdirSync(directory, { recursive: true }); privatePath(directory, "workspace.json");
    mkdirSync(path.join(directory, "chats"), { recursive: true }); privatePath(directory, "chats/check.json");
    mkdirSync(path.join(directory, "projects"), { recursive: true });
    const file = path.join(directory, "workspace.json");
    if (!existsSync(file)) return;
    // Version 1 embedded all diff text in an 8 MiB file, smaller than one valid
    // project. Migrate only after writing individual, bounded chat records.
    const data = JSON.parse(readPrivate(directory, "workspace.json", 224 * 1024 * 1024)) as Stored;
    if (![1, 2].includes(data.version) || !Array.isArray(data.projects) || !Array.isArray(data.chats) || data.chats.length > 1000 ||
      data.projects.some(project => !idPattern.test(project.id) || typeof project.path !== "string" || !Array.isArray(project.files)) ||
      new Set(data.chats.map(chat => chat.id)).size !== data.chats.length) throw new Error("STORAGE_INVALID");
    if (data.defaultProvider !== undefined && !isProvider(data.defaultProvider)) throw new Error("STORAGE_MODEL_INVALID");
    this.value = data;
    for (const chat of data.chats) {
      validateChat(chat); if (!data.projects.some(project => project.id === chat.projectId)) throw new Error("STORAGE_INVALID");
      recovered(chat);
      if (data.version === 1) this.loaded.add(chat.id); else { this.known.add(chat.id); this.startupRecovery.add(chat.id); }
    }
    if (data.version === 1) this.save();
  }
  get defaultProvider(): ProviderId { return this.value.defaultProvider ?? "deepseek"; }
  set defaultProvider(value: ProviderId) { if (!isProvider(value)) throw new Error("MODEL_PROVIDER_INVALID"); this.value.defaultProvider = value; }
  get projects() { return this.value.projects; }
  verificationSettings(project: StoredProject) {
    try {
      const settings = readVerificationSettings(this.directory, project);
      this.verificationViews.set(project.id, settings);
      return settings;
    } catch (error) { this.verificationViews.set(project.id, null); throw error; }
  }
  setVerificationCommand(project: StoredProject, command: string, expectedRevision?: string) {
    this.verificationViews.delete(project.id);
    const saved = saveVerificationSettings(this.directory, project, command, expectedRevision, () => this.save());
    this.verificationViews.set(project.id, saved);
  }
  // Inactive entries contain metadata; call chat() before accessing full content.
  get chats() { return this.value.chats; }
  get activeChatId() { return this.value.activeChatId; }
  set activeChatId(value: string | null) { this.value.activeChatId = value; }
  chat(id: string) {
    const chat = this.value.chats.find(chat => chat.id === id); if (!chat) return undefined;
    if (existsSync(path.join(this.directory, "deletions", `${id}.json`))) { chat.execution = "reconcile"; chat.error = "CHAT_DELETE_INCOMPLETE"; return chat; }
    if (!this.loaded.has(id) && this.known.has(id)) {
      const loaded = JSON.parse(readPrivate(this.directory, `chats/${id}.json`, 224 * 1024 * 1024)) as Chat;
      validateChat(loaded);
      if (loaded.id !== id || loaded.projectId !== chat.projectId) throw new Error("STORAGE_INVALID");
      if ((loaded.provider ?? "deepseek") !== (chat.provider ?? "deepseek") ||
        (loaded.model ?? providerProfile("deepseek").id) !== (chat.model ?? providerProfile("deepseek").id)) throw new Error("STORAGE_MODEL_INVALID");
      if (this.startupRecovery.has(id)) { recovered(loaded); this.startupRecovery.delete(id); }
      delete loaded.historyCompacted;
      const taskRoot = path.join(this.directory, "tasks", id);
      if (loaded.execution === "ended" && existsSync(path.join(taskRoot, "history-compaction.json"))) {
        try {
          const saved: unknown = JSON.parse(readPrivate(taskRoot, "history-compaction.json", 8192));
          const outcome = readCurrentTaskOutcome(taskRoot);
          if (isObject(saved) && saved.version === 1 && isObject(outcome) && outcome.status === "completed" && typeof outcome.threadId === "string" &&
            typeof outcome.turnId === "string" && saved.sourceThreadId === outcome.threadId && saved.sourceTurnId === outcome.turnId && isObject(saved.proof)) loaded.historyCompacted = true;
        } catch { /* The execution path validates the bookmark before using it. */ }
      }
      delete chat.projectMemory;
      delete chat.historyCompacted;
      Object.assign(chat, loaded);
    }
    this.loaded.add(id); return chat;
  }
  async hold<T>(id: string, action: () => Promise<T>): Promise<T> {
    this.held.set(id, (this.held.get(id) ?? 0) + 1);
    try { return await action(); }
    finally { const count = (this.held.get(id) ?? 1) - 1; if (count) this.held.set(id, count); else this.held.delete(id); }
  }
  save() {
    if (this.chats.length > 1000) throw new Error("CHAT_COUNT_LIMIT");
    for (const chat of this.chats) if (this.loaded.has(chat.id) || !this.known.has(chat.id)) {
      validateChat(chat);
      const text = JSON.stringify(chat);
      if (Buffer.byteLength(text) > 224 * 1024 * 1024) throw new Error("STORAGE_SIZE_LIMIT");
      const hash = createHash("sha256").update(text).digest("hex");
      if (this.savedHashes.get(chat.id) !== hash) { writePrivate(this.directory, `chats/${chat.id}.json`, text); this.savedHashes.set(chat.id, hash); }
      this.loaded.add(chat.id); this.known.add(chat.id);
    }
    const index = { version: 2, defaultProvider: this.defaultProvider, projects: this.projects, chats: this.chats.map(summary), activeChatId: this.activeChatId };
    writePrivate(this.directory, "workspace.json", JSON.stringify(index)); this.value.version = 2;
  }
  searchMessages(query:string) {
    const ids:string[]=[];
    for (const chat of this.chats) {
      try {
        const messages = this.loaded.has(chat.id) ? chat.messages :
          (JSON.parse(readPrivate(this.directory, "chats/"+chat.id+".json", 8*1024*1024)) as Chat).messages;
        if (messages.some(m=>m.text.toLowerCase().includes(query))) ids.push(chat.id);
      } catch { /* Skip unavailable histories without changing recovery or selection. */ }
    }
    return ids;
  }
  forget(id: string) {
    this.value.chats = this.chats.filter(chat => chat.id !== id); this.loaded.delete(id); this.known.delete(id); this.savedHashes.delete(id);
    if (this.activeChatId === id) this.activeChatId = this.chats.at(-1)?.id ?? null;
    this.save();
  }
  state(extra: Omit<AppState, keyof Stored | "version">, refreshProjectSettings = false): AppState {
    if (this.activeChatId) this.chat(this.activeChatId);
    if (refreshProjectSettings) this.verificationViews.clear();
    const projects: Project[] = this.projects.map(project => {
      if (!this.verificationViews.has(project.id)) {
        try { this.verificationSettings(project); } catch { /* Show the settings error without blocking unrelated projects. */ }
      }
      const settings = this.verificationViews.get(project.id);
      const { id, name, path, files, excluded } = project;
      return { id, name, path, files, excluded, ...(settings ? { testCommand: settings.command, settingsRevision: settings.revision } : { settingsError: "PROJECT_SETTINGS_RECONCILE_REQUIRED" }) };
    });
    const result = structuredClone({ projects, chats: this.chats.map(chat => publicChat(chat.id === this.activeChatId ? chat : summary(chat))), activeChatId: this.activeChatId, version: this.appVersion, ...extra });
    for (const chat of this.chats) if (chat.id !== this.activeChatId && this.loaded.has(chat.id) && this.known.has(chat.id) && !this.held.has(chat.id) &&
      !["running", "waiting", "paused", "stopping"].includes(chat.execution)) {
      Object.assign(chat, summary(chat)); this.loaded.delete(chat.id); this.savedHashes.delete(chat.id);
    }
    return result;
  }
}
