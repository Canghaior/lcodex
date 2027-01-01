import { BudgetLedger } from "./budget.js";
import { isObject } from "./rpc.js";
import { ResponsesStream } from "./responses-stream.js";
import { assertNoKnownSecrets } from "./outbound-data.js";
import { deepSeekModel, FLASH_OUTPUT } from "./deepseek-model.js";
import { OPENAI_DESKTOP_CONTEXT, OPENAI_LONG_CONTEXT_PRICE, providerProfile, validProviderKey, type ProviderId } from "../src/shared/providers.js";

export { FLASH_PRICE_DATE as PRICE_REVIEW_DATE } from "./deepseek-model.js";
export const REQUEST_RESERVATION_MICROS = 250_000;
export const MAX_OUTPUT_TOKENS = 1_024;
export const PROJECT_MAX_INPUT_BYTES = 98_304;
export const DEEPSEEK_DESKTOP_BYTES = 262_144;
export type RequestEnvelope = Readonly<{ serializedBytes: number; maxBytes: number; blocked: boolean;
  estimatedInputTokenUpperBound?: number; maxInputTokens?: number; blockedReason?: "bytes" | "tokens" }>;

function reportEnvelope(callback: ((envelope: RequestEnvelope) => void) | undefined, serializedBytes: number, maxBytes: number,
  expandedInputBound?: number, blockedReason?: RequestEnvelope["blockedReason"]): void {
  if (!callback) return;
  const blocked = serializedBytes > maxBytes || blockedReason === "tokens";
  // Diagnostics cannot change request validation or leave an unhandled rejection.
  try { void Promise.resolve(callback(Object.freeze({ serializedBytes, maxBytes, blocked,
    ...(expandedInputBound === undefined ? {} : { estimatedInputTokenUpperBound: expandedInputBound,
      maxInputTokens: OPENAI_DESKTOP_CONTEXT.maxInputTokens, ...(blocked ? { blockedReason: blockedReason ?? "bytes" } : {}) }),
  }))).catch(() => {}); }
  catch { /* Optional telemetry must not interrupt the bounded request path. */ }
}
// Reviewed official peak/no-cache rates: CNY 2/M input and 8/M output.
// Reserve 0.25 yuan for each bounded request, with no server-side tools.
export async function requestDeepSeek(
  ledger: BudgetLedger,
  trial: string,
  apiKey: string,
  input: unknown[],
  tools: Record<string, unknown>[],
  toolChoice: unknown,
  fetchImpl: typeof fetch = fetch,
) {
  return sendBoundedDeepSeek(ledger, trial, apiKey, { model: "deepseek-flash", input, tools, tool_choice: toolChoice,
    stream: true, max_output_tokens: MAX_OUTPUT_TOKENS, reasoning: { effort: "none" }, store: false }, fetchImpl);
}

// Callers constrain tools and set output limits before this shared, budgeted HTTP entry.
export async function sendBoundedDeepSeek(ledger: BudgetLedger, trial: string, apiKey: string,
  request: Record<string, unknown>, fetchImpl: typeof fetch = fetch, externalSignal?: AbortSignal, maxInputBytes: 16_384 | 49_152 | typeof PROJECT_MAX_INPUT_BYTES = 16_384) {
  return sendBoundedModel(ledger, trial, apiKey, request, fetchImpl, externalSignal, maxInputBytes, "deepseek", undefined, false, undefined, true);
}

// The desktop may size an outbound copy before dispatch. Always recompute
// from the validated, serialized body at the actual reservation boundary.
export function estimateReservation(provider: ProviderId, serializedBytes: number, input: unknown[], maxOutputTokens: number) {
  const model = providerProfile(provider);
  const reasoningItems = input.filter(item => isObject(item) && item.type === "reasoning").length;
  const inputBound = serializedBytes + 1024 + (provider === "openai" ? reasoningItems * model.maxOutputTokens : 0);
  const rates = provider === "openai" && inputBound > OPENAI_LONG_CONTEXT_PRICE.inputTokenThreshold ? OPENAI_LONG_CONTEXT_PRICE : model;
  return { inputBound, reservation: inputBound * rates.inputMicrosPerToken + maxOutputTokens * rates.outputMicrosPerToken };
}

export async function sendBoundedModel(ledger: BudgetLedger, trial: string, apiKey: string,
  request: Record<string, unknown>, fetchImpl: typeof fetch = fetch, externalSignal?: AbortSignal,
  maxInputBytes: 16_384 | 49_152 | typeof PROJECT_MAX_INPUT_BYTES | typeof OPENAI_DESKTOP_CONTEXT.requestBytes = 16_384, provider: ProviderId = "deepseek",
  onEnvelope?: (envelope: RequestEnvelope) => void, desktopDeepSeek = false, onText?: (text:string)=>void, probe=false) {
  const profile = providerProfile(provider);
  if (ledger.currency !== profile.currency) throw new Error("BUDGET_CURRENCY_MISMATCH");
  if (!validProviderKey(apiKey, provider)) throw new Error("API_INVALID_KEY_FORMAT");
  const model = provider === "deepseek" ? deepSeekModel(request.model,probe) : profile;
  if(probe && (provider!=="deepseek" || desktopDeepSeek))throw Error("API_REQUEST_BOUNDS_REQUIRED");
  if (provider === "openai" && (request.model !== profile.id || request.service_tier !== "default" ||
    !isObject(request.prompt_cache_options) || request.prompt_cache_options.mode !== "explicit" ||
    Object.keys(request.prompt_cache_options).length !== 1)) throw new Error("API_REQUEST_BOUNDS_REQUIRED");
  const interactive = desktopDeepSeek && provider === "deepseek" && ledger.scope === "personal" &&
    maxInputBytes === DEEPSEEK_DESKTOP_BYTES && !!externalSignal;
  if (request.stream !== true || request.store !== false ||
    !Number.isSafeInteger(request.max_output_tokens) || Number(request.max_output_tokens) <= 0 || Number(request.max_output_tokens) > (interactive ? FLASH_OUTPUT.recovery : model.maxOutputTokens) ||
    !(isObject(request.reasoning) && (request.reasoning.effort === model.effort ||
      provider==="deepseek" && request.reasoning.effort==="none") || probe && request.reasoning===undefined) ||
    request.previous_response_id || request.background || request.conversation) throw new Error("API_REQUEST_BOUNDS_REQUIRED");
  const maxOutputTokens = Number(request.max_output_tokens);
  if (!Array.isArray(request.input) || !Array.isArray(request.tools)) throw new Error("API_INVALID_REQUEST");
  const input: unknown[] = request.input;
  const tools: unknown[] = request.tools;
  if (!input.every((item) => isObject(item) && [undefined, "message", "function_call", "function_call_output", "reasoning", "custom_tool_call", "custom_tool_call_output"].includes(item.type as string | undefined))) throw new Error("API_INPUT_TYPE_REFUSED");
  if (!tools.every((tool) => isObject(tool) && (tool.type === "function" || tool.type === "custom" && tool.name === "apply_patch"))) throw new Error("API_SERVER_TOOLS_REFUSED");
  if (input.some((item) => isObject(item) && item.type === "custom_tool_call" && item.name !== "apply_patch")) throw new Error("API_INPUT_TYPE_REFUSED");
  const body = JSON.stringify(request);
  const serializedBytes = Buffer.byteLength(body, "utf8");
  // Explicit caching with no breakpoints prevents unbudgeted cache writes.
  if (provider === "openai" && /"prompt_cache_breakpoint"\s*:/.test(body)) throw new Error("API_CACHE_WRITE_REFUSED");
  // Keep historical probes at 96 KiB even though both desktop caps currently coincide.
  const expandedDeepSeek = desktopDeepSeek && provider === "deepseek" && maxInputBytes === DEEPSEEK_DESKTOP_BYTES;
  const expandedContext = provider === "openai" && maxInputBytes === OPENAI_DESKTOP_CONTEXT.requestBytes;
  if (![16_384, 49_152, PROJECT_MAX_INPUT_BYTES].includes(maxInputBytes) && !expandedContext && !expandedDeepSeek) throw new Error("API_INPUT_SIZE_LIMIT");
  const { inputBound, reservation } = probe
    ? { inputBound: 100_000, reservation: REQUEST_RESERVATION_MICROS }
    : estimateReservation(provider, serializedBytes, input, maxOutputTokens);
  const expandedInputBound = expandedContext ? inputBound : undefined;
  if (serializedBytes > maxInputBytes) {
    reportEnvelope(onEnvelope, serializedBytes, maxInputBytes, expandedInputBound);
    throw new Error("API_INPUT_SIZE_LIMIT");
  }
  assertNoKnownSecrets(body, [apiKey]);
  // The supported protocol is text-only (no image/file payloads).
  for (const item of input) {
    const value = item as Record<string, unknown>;
    if (Array.isArray(value.content) && value.content.some((block) => !isObject(block) || !["input_text", "output_text", "reasoning_text", ...(provider === "openai" ? ["refusal"] : [])].includes(String(block.type)) || block.type === "refusal" && typeof block.refusal !== "string")) throw new Error("API_NON_TEXT_REFUSED");
    if (Array.isArray(value.output)) throw new Error("API_NON_TEXT_REFUSED");
  }
  if (externalSignal?.aborted) throw new Error("API_ABORTED_BEFORE_REQUEST");
  // Flash thinking is included in output_tokens. Reserve its entire output cap
  // plus a conservative UTF-8-byte input bound and protocol allowance. Do not
  // reduce output, omit history or raise the user's budget to make a call fit.
  if (provider === "openai" && inputBound > (expandedContext ? OPENAI_DESKTOP_CONTEXT.maxInputTokens : OPENAI_LONG_CONTEXT_PRICE.inputTokenThreshold)) {
    if (expandedContext) reportEnvelope(onEnvelope, serializedBytes, maxInputBytes, inputBound, "tokens");
    throw new Error("API_INPUT_SIZE_LIMIT");
  }
  reportEnvelope(onEnvelope, serializedBytes, maxInputBytes, expandedInputBound);
  if (externalSignal?.aborted) throw new Error("API_ABORTED_BEFORE_REQUEST");
  const id = ledger.reserve(trial, reservation);
  const controller = new AbortController();
  // A reasoning stream can take longer than a short probe. User stop and
  // the session deadline still interrupt fetch through the external signal.
  const timeoutMs=desktopDeepSeek && provider==="deepseek" && isObject(request.reasoning) && request.reasoning.effort==="high" && externalSignal
    ? 120_000 : 60_000;
  // The outer task deadline still applies. A long active generation should
  // not be mistaken for a stalled provider while SSE data keeps arriving.
  const extended = interactive && maxOutputTokens > model.maxOutputTokens;
  const timer = setTimeout(() => controller.abort(), extended ? 180_000 : timeoutMs);
  try {
    const result = await fetchImpl(profile.endpoint, {
      method: "POST", redirect: "error", signal: externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body,
    });
    if (!result.ok) {
      await result.body?.cancel();
      throw new Error(`API_HTTP_${result.status}`);
    }
    if (!result.headers.get("content-type")?.includes("text/event-stream") || !result.body) throw new Error("API_EXPECTED_SSE");
    const reader = result.body.getReader();
    let pendingText = "", lastSent = 0;
    const publicMessages = new Set<string>();
    const parser = new ResponsesStream(event => {
      if (!onText) return;
      if (event.type==="response.output_item.added" && isObject(event.item) && event.item.type==="message" &&
          event.item.role==="assistant" && typeof event.item.id==="string") publicMessages.add(event.item.id);
      if (event.type!=="response.output_text.delta" || typeof event.item_id!=="string" ||
          !publicMessages.has(event.item_id) || typeof event.delta!=="string" || pendingText.length>=65536) return;
      pendingText += event.delta;
      // Only complete lines from public assistant messages. Keep unfinished
      // tokens, reasoning and all tool events away from the preview channel.
      const end = pendingText.lastIndexOf("\n");
      if (end<=0 || Date.now()-lastSent<150) return;
      const excerpt = pendingText.slice(0,end);
      try {
        assertNoKnownSecrets(excerpt,[apiKey]);
        if (!/sk-|authorization|bearer |private key|api[_ -]?key/i.test(excerpt)) onText(excerpt.slice(-3000));
      } catch { /* Diagnostics cannot interrupt settlement. */ }
      lastSent=Date.now();
    }, extended);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let wire = "";
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (extended && chunk.value.byteLength) timer.refresh();
        const text = decoder.decode(chunk.value, { stream: true });
        parser.push(text);
        wire += text;
      }
      const tail = decoder.decode();
      parser.push(tail);
      wire += tail;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const parsed = parser.finish();
    const usage = parsed.response.usage;
    if (!isObject(usage) || !Number.isSafeInteger(usage.input_tokens) || !Number.isSafeInteger(usage.output_tokens) || Number(usage.input_tokens) < 0 || Number(usage.output_tokens) < 0) throw new Error("API_USAGE_UNKNOWN");
    const inputTokens = Number(usage.input_tokens);
    const outputTokens = Number(usage.output_tokens);
    const reasoningTokens = isObject(usage.output_tokens_details) ? usage.output_tokens_details.reasoning_tokens : undefined;
    if (provider === "openai" && isObject(usage.input_tokens_details) &&
      usage.input_tokens_details.cache_write_tokens !== undefined && usage.input_tokens_details.cache_write_tokens !== 0) throw new Error("API_CACHE_USAGE_UNEXPECTED");
    if (reasoningTokens !== undefined && (!Number.isSafeInteger(reasoningTokens) || Number(reasoningTokens) < 0 || Number(reasoningTokens) > outputTokens)) throw new Error("API_USAGE_INVALID");
    const actualRates = provider === "openai" && inputTokens > OPENAI_LONG_CONTEXT_PRICE.inputTokenThreshold ? OPENAI_LONG_CONTEXT_PRICE : model;
    const estimatedMicros = inputTokens * actualRates.inputMicrosPerToken + outputTokens * actualRates.outputMicrosPerToken;
    if (!Number.isSafeInteger(estimatedMicros)) throw new Error("API_USAGE_INVALID");
    ledger.settle(id, estimatedMicros);
    if (inputTokens > inputBound || outputTokens > maxOutputTokens || estimatedMicros > reservation) throw new Error("API_BOUNDS_VIOLATED");
    return { ...parsed, wire, usage: { inputTokens, outputTokens, estimatedMicros, ...(reasoningTokens === undefined ? {} : { reasoningTokens: Number(reasoningTokens) }) }, requestedModel: model.id };
  } catch (error) {
    // Network/HTTP failure or missing usage leaves its reservation pending. No automatic retry.
    controller.abort();
    if (error instanceof Error && /^(API_|SSE_|BUDGET_)[A-Z0-9_]+$/.test(error.message)) throw error;
    throw new Error("API_REQUEST_FAILED_USAGE_UNKNOWN");
  } finally { clearTimeout(timer); }
}
