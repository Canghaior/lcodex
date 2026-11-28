import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { privatePath } from "../../../validation/private-files.js";
import { isObject } from "../../../validation/rpc.js";

const MAX_ROLLOUT_BYTES = 32 * 1024 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_LINES = 131_072;
const rolloutTypes = new Set(["session_meta", "response_item", "inter_agent_communication", "inter_agent_communication_metadata",
  "compacted", "turn_context", "token_usage_record", "world_state", "retained_context", "security_risk_score", "event_msg", "realtime_item"]);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const samePath = (left: string, right: string) => process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
const normalizedPath = (value: string) => path.resolve(process.platform === "win32" && /^\\\\\?\\[a-z]:\\/i.test(value) ? value.slice(4) : value);
function requireEvidence(value: unknown, code = "COMPACTION_ROLLOUT_INVALID"): asserts value { if (!value) throw new Error(code); }

export type RolloutEvidence = Readonly<{
  threadId: string;
  relativePath: string;
  sha256: string;
  byteLength: number;
  forkedFromId: string | null;
}>;
export type CompactionEvidence = Readonly<{
  version: 1;
  sourceThreadId: string;
  sourceRelativePath: string;
  sourceSha256: string;
  forkThreadId: string;
  forkRelativePath: string;
  forkSha256: string;
  compactTurnId: string;
  compactedRecordSha256: string;
  compactedRecordCount: number;
  replacementItemCount: number;
  startedLine: number;
  completedLine: number;
}>;
type RolloutLine = { type: string; payload: Record<string, unknown>; raw: Buffer };
type Captured = { home: string; fileIdentity: string; bytes: Buffer; lines: RolloutLine[] };
// Raw history can contain private reasoning and project text. It is never a
// serializable field of the public proof, nor accepted back from IPC or disk.
const captures = new WeakMap<RolloutEvidence, Captured>();

const identity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
const stable = (left: BigIntStats, right: BigIntStats) => identity(left) === identity(right) && left.nlink === 1n && right.nlink === 1n &&
  left.isFile() && right.isFile() && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;

function protectedStat(home: string, relative: string): BigIntStats {
  // Validate every existing ancestor, including those above the caller's home.
  privatePath(home, ".compaction-path-check");
  requireEvidence(samePath(realpathSync.native(home), home));
  const parts = relative.split("/"); let current = home;
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]!);
    let stat: BigIntStats;
    try { stat = lstatSync(current, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("COMPACTION_ROLLOUT_MISSING");
      throw error;
    }
    const last = index === parts.length - 1;
    requireEvidence(!stat.isSymbolicLink() && (last ? stat.isFile() && stat.nlink === 1n : stat.isDirectory()));
    if (last) return stat;
  }
  throw new Error("COMPACTION_ROLLOUT_INVALID");
}

function parseLines(bytes: Buffer, threadId: string): { lines: RolloutLine[]; forkedFromId: string | null } {
  requireEvidence(bytes.length > 0 && bytes.at(-1) === 10);
  const decoder = new TextDecoder("utf-8", { fatal: true }), lines: RolloutLine[] = [];
  let start = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(10, start);
    requireEvidence(end > start && end - start <= MAX_LINE_BYTES && lines.length < MAX_LINES);
    const raw = bytes.subarray(start, end + 1);
    const value: unknown = JSON.parse(decoder.decode(raw));
    requireEvidence(isObject(value) && typeof value.timestamp === "string" && Number.isFinite(Date.parse(value.timestamp)) &&
      typeof value.type === "string" && rolloutTypes.has(value.type) && isObject(value.payload) &&
      (value.ordinal === undefined || Number.isSafeInteger(value.ordinal) && Number(value.ordinal) >= 0));
    lines.push({ type: value.type, payload: value.payload, raw });
    start = end + 1;
  }
  const meta = lines[0];
  requireEvidence(meta?.type === "session_meta" && meta.payload.id === threadId && meta.payload.cli_version === "0.162.0" &&
    lines.slice(1).every(line => line.type !== "session_meta"));
  const parent = meta.payload.forked_from_id;
  requireEvidence(parent === undefined || parent === null || typeof parent === "string" && uuid.test(parent) && parent !== threadId);
  return { lines, forkedFromId: typeof parent === "string" ? parent : null };
}

// Call only after the coordinator has established the relevant owner is idle or
// ended. Missing is distinct solely for a validated, lazily-created fork path;
// callers must not turn any other refusal into an optional pre-fork snapshot.
export function captureRollout(home: string, enginePath: unknown, threadId: string): RolloutEvidence {
  let fd: number | undefined;
  try {
    requireEvidence(typeof home === "string" && path.isAbsolute(home) && typeof enginePath === "string" && path.isAbsolute(enginePath) && uuid.test(threadId));
    const base = normalizedPath(home), absolute = normalizedPath(enginePath);
    const relative = path.relative(base, absolute).split(path.sep).join("/");
    requireEvidence(new RegExp(`^sessions/[0-9]{4}/[0-9]{2}/[0-9]{2}/rollout-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-${threadId}\\.jsonl$`).test(relative));
    const expected = protectedStat(base, relative);
    requireEvidence(expected.size > 0n && expected.size <= BigInt(MAX_ROLLOUT_BYTES));
    fd = openSync(absolute, constants.O_RDONLY);
    const opened = fstatSync(fd, { bigint: true });
    // Compare the retained handle before reading, so a path replacement cannot
    // trick the reader into fetching another file and merely rejecting it later.
    requireEvidence(stable(expected, opened) && stable(opened, protectedStat(base, relative)));
    const buffer = Buffer.alloc(Number(opened.size) + 1); let read = 0;
    while (read < buffer.length) {
      const count = readSync(fd, buffer, read, buffer.length - read, read);
      if (!count) break;
      read += count;
    }
    requireEvidence(read === Number(opened.size) && stable(opened, fstatSync(fd, { bigint: true })) && stable(opened, protectedStat(base, relative)));
    const bytes = buffer.subarray(0, read), parsed = parseLines(bytes, threadId);
    const evidence: RolloutEvidence = Object.freeze({ threadId, relativePath: relative, sha256: digest(bytes), byteLength: read, forkedFromId: parsed.forkedFromId });
    captures.set(evidence, { home: base, fileIdentity: identity(opened), bytes, lines: parsed.lines });
    return evidence;
  } catch (error) {
    if (error instanceof Error && error.message === "COMPACTION_ROLLOUT_MISSING" && fd === undefined) throw error;
    throw new Error("COMPACTION_ROLLOUT_INVALID");
  } finally { if (fd !== undefined) closeSync(fd); }
}

function captured(evidence: RolloutEvidence): Captured {
  const value = captures.get(evidence);
  requireEvidence(value, "COMPACTION_EVIDENCE_INVALID");
  return value;
}

export function assertRolloutTurnWorkspace(evidence: RolloutEvidence, turnId: string, workspace: string) {
  const context = captured(evidence).lines.findLast(line => line.type === "turn_context" && line.payload.turn_id === turnId)?.payload;
  requireEvidence(path.isAbsolute(workspace) && typeof context?.cwd === "string" && path.isAbsolute(context.cwd) &&
    samePath(normalizedPath(workspace), normalizedPath(context.cwd)), "COMPACTION_HISTORY_MISMATCH");
}

export function assertRolloutInterrupted(evidence: RolloutEvidence, turnId: string) {
  const events = captured(evidence).lines.filter(line => line.type === "event_msg").map(line => line.payload);
  const lastStart = events.findLastIndex(event => event.type === "task_started");
  const aborted = events.filter(event => event.type === "turn_aborted" && event.turn_id === turnId);
  requireEvidence(lastStart >= 0 && events[lastStart]?.turn_id === turnId && aborted.length === 1 && aborted[0]?.reason === "interrupted" &&
    events.indexOf(aborted[0]) > lastStart, "TASK_CONTINUATION_REFUSED");
}

function validTextParts(value: unknown, kinds: readonly string[]): boolean {
  return Array.isArray(value) && value.every(part => isObject(part) && typeof part.type === "string" && kinds.includes(part.type) &&
    (part.type === "refusal" ? typeof part.refusal === "string" : typeof part.text === "string"));
}

function validReplacementItem(value: unknown): boolean {
  if (!isObject(value) || typeof value.type !== "string" || value.id !== undefined && value.id !== null && typeof value.id !== "string") return false;
  switch (value.type) {
    case "message": return ["system", "developer", "user", "assistant"].includes(String(value.role)) && validTextParts(value.content, ["input_text", "output_text", "refusal"]);
    case "reasoning": return validTextParts(value.summary, ["summary_text"]) &&
      (value.content === undefined || value.content === null || validTextParts(value.content, ["reasoning_text"])) &&
      (value.encrypted_content === undefined || value.encrypted_content === null || typeof value.encrypted_content === "string");
    case "function_call": return typeof value.name === "string" && typeof value.arguments === "string" && typeof value.call_id === "string";
    case "custom_tool_call": return typeof value.name === "string" && typeof value.input === "string" && typeof value.call_id === "string";
    case "function_call_output": case "custom_tool_call_output": return typeof value.call_id === "string" && typeof value.output === "string";
    case "compaction": return typeof value.encrypted_content === "string" && value.encrypted_content.length > 0;
    case "context_compaction": return value.encrypted_content === undefined || value.encrypted_content === null || typeof value.encrypted_content === "string";
    default: return false;
  }
}

function validCompacted(line: RolloutLine, turnId: string): boolean {
  const value = line.payload, history = value.replacement_history;
  if (line.type !== "compacted" || typeof value.message !== "string" || !Array.isArray(history) || !history.length || !history.every(validReplacementItem)) return false;
  if (value.replacement_history_metadata !== undefined && (!Array.isArray(value.replacement_history_metadata) ||
    value.replacement_history_metadata.length !== history.length || !value.replacement_history_metadata.every(isObject))) return false;
  if (value.resume_metadata !== undefined && value.resume_metadata !== null &&
    (!isObject(value.resume_metadata) || value.resume_metadata.last_started_turn_id !== turnId)) return false;
  return true;
}

export function verifyForkCompaction(originalBefore: RolloutEvidence, originalAfter: RolloutEvidence,
  forkBefore: RolloutEvidence | undefined, forkAfter: RolloutEvidence, compactTurnId: string): CompactionEvidence {
  const source = captured(originalBefore), sourceAfter = captured(originalAfter), fork = captured(forkAfter);
  requireEvidence(originalBefore.threadId === originalAfter.threadId && originalBefore.relativePath === originalAfter.relativePath &&
    samePath(source.home, sourceAfter.home) && source.fileIdentity === sourceAfter.fileIdentity && source.bytes.equals(sourceAfter.bytes), "COMPACTION_SOURCE_CHANGED");
  requireEvidence(uuid.test(compactTurnId) && forkAfter.threadId !== originalBefore.threadId && forkAfter.forkedFromId === originalBefore.threadId &&
    samePath(source.home, fork.home) && forkAfter.relativePath !== originalBefore.relativePath && fork.fileIdentity !== source.fileIdentity, "COMPACTION_FORK_INVALID");
  let firstNewLine = 1;
  if (forkBefore) {
    const before = captured(forkBefore);
    requireEvidence(forkBefore.threadId === forkAfter.threadId && forkBefore.forkedFromId === forkAfter.forkedFromId &&
      forkBefore.relativePath === forkAfter.relativePath && samePath(before.home, fork.home) && before.fileIdentity === fork.fileIdentity &&
      before.bytes.length <= fork.bytes.length && fork.bytes.subarray(0, before.bytes.length).equals(before.bytes), "COMPACTION_FORK_INVALID");
    firstNewLine = before.lines.length;
  }
  const target = (line: RolloutLine, type: string) => line.type === "event_msg" && line.payload.type === type && line.payload.turn_id === compactTurnId;
  requireEvidence(!source.lines.some(line => line.payload.turn_id === compactTurnId), "COMPACTION_RECORD_INVALID");
  const starts = fork.lines.flatMap((line, index) => target(line, "task_started") ? [index] : []);
  const ends = fork.lines.flatMap((line, index) => target(line, "task_complete") ? [index] : []);
  requireEvidence(starts.length === 1 && ends.length === 1, "COMPACTION_RECORD_INVALID");
  const started = starts[0]!, completed = ends[0]!;
  requireEvidence(started >= firstNewLine && completed > started, "COMPACTION_RECORD_INVALID");
  const final = fork.lines[completed]!.payload;
  requireEvidence((final.error === undefined || final.error === null) && (final.last_agent_message === null || typeof final.last_agent_message === "string"), "COMPACTION_RECORD_INVALID");
  const records: RolloutLine[] = [];
  for (let index = started + 1; index < fork.lines.length; index++) {
    const line = fork.lines[index]!, value = line.payload;
    if (line.type === "event_msg") {
      requireEvidence(!["task_started", "turn_started", "turn_aborted", "error", "thread_rolled_back"].includes(String(value.type)) &&
        (!["task_complete", "turn_complete"].includes(String(value.type)) || index === completed) &&
        (value.thread_id === undefined || value.thread_id === forkAfter.threadId), "COMPACTION_RECORD_INVALID");
    }
    if (line.type === "compacted") {
      requireEvidence(index < completed && validCompacted(line, compactTurnId), "COMPACTION_RECORD_INVALID");
      records.push(line);
    }
  }
  requireEvidence(records.length > 0, "COMPACTION_RECORD_INVALID");
  return Object.freeze({ version: 1, sourceThreadId: originalBefore.threadId, sourceRelativePath: originalBefore.relativePath, sourceSha256: originalBefore.sha256,
    forkThreadId: forkAfter.threadId, forkRelativePath: forkAfter.relativePath, forkSha256: forkAfter.sha256, compactTurnId,
    compactedRecordSha256: digest(Buffer.concat(records.map(line => line.raw))), compactedRecordCount: records.length,
    replacementItemCount: (records.at(-1)!.payload.replacement_history as unknown[]).length, startedLine: started + 1, completedLine: completed + 1 });
}
