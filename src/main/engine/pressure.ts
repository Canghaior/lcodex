import { setTimeout as delay } from "node:timers/promises";
import { isObject } from "../../../validation/rpc.js";
import { estimateReservation } from "../../../validation/deepseek-request.js";
import { OPENAI_DESKTOP_CONTEXT, type ProviderId } from "../../shared/providers.js";

// Only classify read results for possible omission from an outbound copy.
// This function does not authorize PowerShell, read a path or execute code.
function sourceRead(cmd:string){
  if(cmd.length>4096)return false;
  const parts=cmd.split(";").map(s=>s.trim());
  const read=/^Get-Content [\p{L}\p{N}_.\\/: '"-]+(?:\s*\|\s*Select-Object(?: -(?:Skip|First|Last) \d{1,6}){1,2})?$/iu;
  const separator=/^Write-Output ["'](?:`n)?[\p{L}\p{N}_. /:-]+["']$/iu;
  return parts.length<=15 && read.test(parts[0]!) && parts.every(s=>read.test(s)||separator.test(s));
}

// Only condense a request copy. The exact tool history and every call ID
// remain in the engine rollout, including the full text of older reads.
export function reduceReads(request: Record<string, unknown>, cap: number, afterChange = false, verification = "", tight = false) {
  if (!Array.isArray(request.input) || !afterChange && Buffer.byteLength(JSON.stringify(request)) < cap * 0.75) return request;
  const input = [...request.input], reads = new Map<string, string>(), seen = new Set<string>();
  const original = request.input;
  const successHeader = /^(?:Chunk ID: [\w-]+\r?\n)?(?:Wall time: [0-9.]+ seconds\r?\n)?Process exited with code 0(?:\r?\n|$)/;
  for (const item of input) {
    if (!isObject(item) || item.type !== "function_call" || item.name !== "exec_command" ||
        typeof item.call_id !== "string" || typeof item.arguments !== "string") continue;
    try {
      const { cmd } = JSON.parse(item.arguments);
      if (typeof cmd !== "string" || cmd === verification) continue;
      const search=/^Select-String -(?:Literal)?Path [\p{L}\p{N}_./\\-]+ -Pattern (["'])[\p{L}\p{N} _.=:?|*\\^+()[\]{}-]{1,256}\1(?: -Context \d{1,2}(?:,\d{1,2})?)?$/iu;
      if (sourceRead(cmd) || search.test(cmd)) reads.set(item.call_id, cmd);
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
        !successHeader.test(item.output)) continue;
    const key = JSON.stringify([reads.get(item.call_id), item.output.replace(successHeader, "")]);
    const duplicate = seen.has(key);
    if (!beforeEdit && !duplicate && recent.size < (tight ? 1 : 3)) {
      recent.add(item.call_id);
      seen.add(key); // Refer only to a later, complete result.
      continue;
    }
    input[i] = { ...item, output: duplicate ? "[Duplicate read. Identical output follows in a later result.]" :
      tight ? "[Older successful read omitted locally to fit this request. Read targeted current lines if needed.]" :
      item.output.slice(0, 600) + "\n[Older read shortened locally. Read current lines if needed.]\n" + item.output.slice(-360) };
  }
  return input.some((item, i) => item !== original[i]) ? { ...request, input } : request;
}

export function fitRequest(request: Record<string, unknown>, provider: ProviderId, cap: number,
  available: number | null, pressure: boolean, verification: string) {
  const measure = (body: Record<string, unknown>) => {
    const bytes = Buffer.byteLength(JSON.stringify(body));
    const { inputBound, reservation } = estimateReservation(provider, bytes, body.input as unknown[], Number(body.max_output_tokens));
    return { bytes, fits: bytes <= cap && (available === null || reservation <= available) &&
      (provider !== "openai" || inputBound <= OPENAI_DESKTOP_CONTEXT.maxInputTokens) };
  };
  const normal = reduceReads(request, cap, pressure, verification);
  const before = measure(normal);
  if (before.fits) return normal;
  // Only sacrifice additional context when doing so actually avoids a refusal.
  const tight = reduceReads(request, cap, true, verification, true);
  return measure(tight).fits ? tight : normal;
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
