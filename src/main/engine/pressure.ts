import { setTimeout as delay } from "node:timers/promises";
import { isIP } from "node:net";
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

// A fresh isolated review copy has a new directory and root marker on each
// turn. Only fold an older host pair if both messages are otherwise identical
// to the current pair. Never collapse a user message in isolation.
export function foldEnvironments(request:Record<string,unknown>,workspace:string) {
  if(!Array.isArray(request.input))return request;
  const input=[...request.input];
  const text=(item:unknown,role:string)=>{
    if(!isObject(item)||item.role!==role||item.type!=="message"||!Array.isArray(item.content)||item.content.length!==1)return;
    const part=item.content[0];
    return isObject(part)&&part.type==="input_text"&&typeof part.text==="string"?part.text:undefined;
  };
  const uuid="[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
  const pathPattern=new RegExp("^(.+\\\\reviews\\\\)("+uuid+")\\\\workspace$","i");
  const current=pathPattern.exec(workspace);
  if(!current)return request;
  let latest:string|undefined,changed=false;
  for(let i=input.length-2;i>=0;i--){
    const permissions=text(input[i],"system"),env=text(input[i+1],"user");
    if(!permissions?.startsWith("<permissions instructions>")||!env?.startsWith("<environment_context>"))continue;
    const cwd=/<cwd>([^<>\r\n]+)<\/cwd>/.exec(env)?.[1];
    const match=cwd && pathPattern.exec(cwd);
    if(!match||match[1]!==current[1]||!permissions.includes(cwd))continue;
    const prefix=match[1]!+match[2]!;
    const signature=JSON.stringify([permissions.replaceAll(prefix,"[review]"),
      env.replaceAll(prefix,"[review]").replace(new RegExp("\\.lcodex-root-"+uuid+"(?=</path>)","gi"),".lcodex-root-[id]")]);
    if(!latest){
      if(cwd!==workspace)return request;
      latest=signature;
    }else if(cwd!==workspace&&signature===latest){
      for(const offset of [0,1]){
        const original=input[i+offset];
        input[i+offset]={...original,content:[{...original.content[0],text:offset===0?
          "[Historical sandbox rules identical to the current rules for a previous isolated copy.]":
          "[Equivalent historical environment. Previous working directory is obsolete.]"}]};
      }
      changed=true;
    }
  }
  return changed?{...request,input}:request;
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
  available: number | null, pressure: boolean, verification: string,workspace?:string) {
  const measure = (body: Record<string, unknown>) => {
    const bytes = Buffer.byteLength(JSON.stringify(body));
    const { inputBound, reservation } = estimateReservation(provider, bytes, body.input as unknown[], Number(body.max_output_tokens));
    return { bytes, fits: bytes <= cap && (available === null || reservation <= available) &&
      (provider !== "openai" || inputBound <= OPENAI_DESKTOP_CONTEXT.maxInputTokens) };
  };
  const history=provider==="deepseek" && workspace && (pressure || !measure(request).fits)
    ? foldEnvironments(request,workspace) : request;
  const normal = reduceReads(history, cap, pressure, verification);
  const before = measure(normal);
  if (before.fits) return normal;
  // Only sacrifice additional context when doing so actually avoids a refusal.
  const tight = reduceReads(history, cap, true, verification, true);
  return measure(tight).fits ? tight : normal;
}

function failedConnect(error:unknown) {
  return isObject(error) && error.syscall==="connect" && error.port===443 &&
    typeof error.address==="string" && isIP(error.address)!==0 &&
    (error.code==="ENETUNREACH" || error.code==="EHOSTUNREACH" || error.code==="ECONNREFUSED");
}

// Only a failed lookup or a refused/unreachable TCP connect can retry.
// One reservation and deadline. Never replay a stream or an ambiguous send.
export function retryLookup(transport: typeof fetch, notify: () => void, checkpoint:()=>number=()=>0): typeof fetch {
  let attempts=0,last=-1;
  return async (url, init) => {
    try { return await transport(url, init); }
    catch (error) {
      const cause = error instanceof TypeError ? error.cause : undefined;
      if (attempts>=2 || checkpoint()<=last || init?.signal?.aborted || !isObject(cause) || typeof url !== "string") throw error;
      const endpoint = new URL(url);
      // Dual-stack fetch can report an AggregateError. Every address attempt
      // must prove a pre-send failure. A single ambiguous result vetoes retry.
      const aggregate=cause instanceof AggregateError;
      const lookup = !aggregate && cause.syscall === "getaddrinfo" && cause.code === "EAI_AGAIN" && cause.hostname === endpoint.hostname;
      const connect = endpoint.protocol==="https:" && !endpoint.port && (aggregate ?
        Array.isArray(cause.errors) && cause.errors.length>0 && cause.errors.length<=16 &&
        Array.from(cause.errors).every(failedConnect) : failedConnect(cause));
      if (!lookup && !connect) throw error;
      attempts++;
      last=checkpoint();
      notify();
      await delay(connect ? 1500 : 450, undefined, { signal: init?.signal ?? undefined });
      init?.signal?.throwIfAborted();
      return transport(url, init);
    }
  };
}
