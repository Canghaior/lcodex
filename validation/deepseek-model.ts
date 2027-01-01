// Official peak, cache-miss rates checked on FLASH_PRICE_DATE. The small P1 probe
// and desktop agent share one model ID, never a provider fallback.
export const FLASH_PRICE_DATE = "2026-12-31";
export const FLASH_MODEL = {
  id: "deepseek-flash", version: "DeepSeek-V4.1-Flash-1214", label: "DeepSeek Flash",
  effort: "none", maxOutputTokens: 1024, inputMicrosPerToken: 2, outputMicrosPerToken: 8,
} as const;

export const DESKTOP_MODEL = {
  ...FLASH_MODEL, effort: "high", maxOutputTokens: 8192,
} as const;

// Local per-response choices for interactive Flash sessions, including reasoning.
// The probe, explicit compaction and the development ledger keep separate limits.
export const FLASH_OUTPUT = Object.freeze({ quick: 16_384, standard: 32_768, deep: 65_536, recovery: 131_072 });

export function deepSeekModel(id: unknown, probe=false) {
  if (id === FLASH_MODEL.id) return probe ? FLASH_MODEL : DESKTOP_MODEL;
  throw new Error("API_REQUEST_BOUNDS_REQUIRED");
}
