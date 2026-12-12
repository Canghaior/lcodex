import { setTimeout as delay } from "node:timers/promises";
import { isObject } from "../../../validation/rpc.js";

// Only condense a request copy. The exact tool history and every call ID
// remain in the engine rollout, including the full text of older reads.
export function reduceReads(request: Record<string, unknown>, cap: number, afterChange = false) {
  if (!Array.isArray(request.input) || !afterChange && Buffer.byteLength(JSON.stringify(request)) < cap * 0.75) return request;
  const input = [...request.input], reads = new Set<string>(), seen = new Set<string>();
  for (const item of input) {
    if (!isObject(item) || item.type !== "function_call" || item.name !== "exec_command" ||
        typeof item.call_id !== "string" || typeof item.arguments !== "string") continue;
    try {
      const { cmd } = JSON.parse(item.arguments);
      if (typeof cmd === "string" && /^Get-Content [\p{L}\p{N}_.\\/: '"-]+$/iu.test(cmd)) reads.add(item.call_id);
    } catch { /* malformed commands are never condensed */ }
  }
  const recent = new Set<string>();
  let beforeEdit = false;
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i];
    if (afterChange && isObject(item) && item.type === "custom_tool_call_output" && typeof item.output === "string" &&
        /^Exit code: 0\b/.test(item.output)) beforeEdit = true;
    if (!isObject(item) || item.type !== "function_call_output" || typeof item.output !== "string" ||
        typeof item.call_id !== "string" || !reads.has(item.call_id) || item.output.length < 2048 ||
        !/^(?:Chunk ID: [\w-]+\r?\n)?(?:Wall time: [0-9.]+ seconds\r?\n)?Process exited with code 0(?:\r?\n|$)/.test(item.output)) continue;
    const duplicate = seen.has(item.output);
    seen.add(item.output);
    if (!beforeEdit && !duplicate && recent.size < 3) { recent.add(item.call_id); continue; }
    input[i] = { ...item, output: duplicate ? "[Duplicate read. Identical output follows in a later result.]" :
      item.output.slice(0, 600) + "\n[Older read shortened locally. Read current lines if needed.]\n" + item.output.slice(-360) };
  }
  return { ...request, input };
}

// A DNS lookup error happens before TCP or any HTTP bytes. Both attempts
// share one reservation, one deadline and at most one transmitted request.
export function retryLookup(transport: typeof fetch, notify: () => void): typeof fetch {
  let used = false;
  return async (url, init) => {
    try { return await transport(url, init); }
    catch (error) {
      const cause = error instanceof TypeError ? error.cause : undefined;
      if (used || init?.signal?.aborted || !isObject(cause) || cause.syscall !== "getaddrinfo" ||
          cause.code !== "EAI_AGAIN" || typeof url !== "string" || cause.hostname !== new URL(url).hostname) throw error;
      used = true;
      notify();
      await delay(450, undefined, { signal: init?.signal ?? undefined });
      init?.signal?.throwIfAborted();
      return transport(url, init);
    }
  };
}
