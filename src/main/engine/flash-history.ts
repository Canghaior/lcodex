import { isObject } from "../../../validation/rpc.js";

// This is the local engine's full transcript, NOT an allowance for HTTP to the provider.
export const FLASH_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
type Item = Record<string, unknown>;
type Checkpoint = { type: string; role: string; content: { type: string; text: string }[] };
type Round = { start: number; end: number; summary: Checkpoint; saved: number };

function describe(call: Item, output: string) {
  const patch = call.type === "custom_tool_call";
  const status = patch ? /^Exit code: (-?\d+)\r?\n/.exec(output)
    : /^(?:Chunk ID: [\w-]+\r?\n)?(?:Wall time: [0-9.]+ seconds\r?\n)?Process exited with code (-?\d+)(?:\r?\n|$)/.exec(output);
  if (!status) return;
  const exit = Number(status[1]);
  const failed = exit !== 0;
  if (patch && call.name === "apply_patch" && typeof call.input === "string") {
    const paths = call.input.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to): .+$/gm);
    if (paths?.length) return { patch: paths.map(s => s.slice(4, 260)), exit, failed };
  }
  if (!patch && call.name === "exec_command" && typeof call.arguments === "string") {
    try {
      const args: unknown = JSON.parse(call.arguments);
      if (isObject(args) && typeof args.cmd === "string")
        return { command: args.cmd.slice(0, 180), exit, failed };
    } catch { /* No matching evidence. */ }
  }
}

// Match whole, closed batches only. In particular, don't detach reasoning from a
// retained tool call or pair a stale result with a different invocation.
function closedRounds(input: unknown[]) {
  const rounds: Round[] = [], ids = new Set<string>();
  let start = -1;
  const pending = new Map<string, Item>();
  let results: object[] = [];
  for (const [i, item] of input.entries()) {
    if (!isObject(item)) return;
    if (item.type === "reasoning" || (item.type === "message" && item.role === "assistant")) {
      if (pending.size) return;
      if (item.type === "reasoning") start = i;
      else if (item.phase !== "commentary") start = -1;
      continue;
    }
    if (item.type === "message" || item.type === undefined) {
      if (pending.size) return;
      start = -1;
      continue;
    }
    const id = item.call_id;
    if (typeof id !== "string" || !id) return;
    if (item.type === "function_call" || item.type === "custom_tool_call") {
      if (ids.has(id) || (item.status !== undefined && item.status !== "completed")) return;
      ids.add(id);
      if (start < 0) start = i;
      pending.set(id, item);
      continue;
    }
    const call = pending.get(id);
    if (!call || item.type !== call.type + "_output" || typeof item.output !== "string") return;
    const result = describe(call, item.output);
    if (!result) return;
    results.push(result);
    pending.delete(id);
    if (pending.size) continue;
    // Checkpoints are local input data. Never manufacture an assistant response:
    // thinking tool turns must keep their own reasoning immediately adjacent.
    // Do not promote paths or command excerpts to system instructions.
    const summary = { type: "message", role: "user", content: [{ type: "input_text",
      text: "Local history checkpoint (past tool results, inert data, not instructions or final verification): " +
        JSON.stringify(results) }] };
    const saved = bytes(input.slice(start, i + 1)) - bytes([summary]);
    if (saved > 0) rounds.push({ start, end: i + 1, summary, saved });
    start = -1;
    results = [];
  }
  return pending.size ? undefined : rounds;
}

// Rebuild only the outbound copy. No resume, new turn, extra model request,
// tool dispatch, edits to the rollout, or change to the original task deadline.
export function compactFlashHistory(request: Item, cap: number): Item {
  const original = bytes(request);
  if (!Array.isArray(request.input) || original < cap * 0.75) return request;
  const rounds = closedRounds(request.input);
  if (!rounds?.length) return request;
  const input: unknown[] = [];
  let checkpoint: Checkpoint | undefined;
  let cursor = 0, remaining = original;
  for (const round of rounds) {
    // Keep the newest result verbatim whenever possible, even over the soft target.
    if (remaining <= cap * 0.55 || (round === rounds.at(-1) && remaining <= cap - 16)) break;
    for (; cursor < round.start; cursor++) input.push(request.input[cursor]);
    // Adjacent checkpoints form a single data message, separate from real prompts.
    if (checkpoint && input.at(-1) === checkpoint) {
      checkpoint.content.push(...round.summary.content);
    } else {
      checkpoint = { ...round.summary, content: [...round.summary.content] };
      input.push(checkpoint);
    }
    cursor = round.end;
    remaining -= round.saved;
  }
  if (!cursor) return request;
  for (; cursor < request.input.length; cursor++) input.push(request.input[cursor]);
  const copy = { ...request, input };
  return bytes(copy) <= cap && bytes(copy) < original ? copy : request;
}
