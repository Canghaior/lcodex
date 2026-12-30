// Only these immutable profiles may authorize execution. Historical snapshots
// with another shape remain readable as evidence, never as a new grant.
export const LEGACY = Object.freeze({ requests: 8, tools: 12, toolRounds: 8, consecutiveFailures: 2, durationMs: 180_000, commandMs: 45_000 });
export type ExecutionLimits = Readonly<Record<keyof typeof LEGACY, number>>;
export const PROFILES = Object.freeze({
  quick: Object.freeze({ requests: 12, tools: 24, toolRounds: 12, consecutiveFailures: 3, durationMs: 300_000, commandMs: 60_000 }),
  standard: Object.freeze({ requests: 40, tools: 100, toolRounds: 40, consecutiveFailures: 4, durationMs: 1_800_000, commandMs: 120_000 }),
  deep: Object.freeze({ requests: 100, tools: 300, toolRounds: 100, consecutiveFailures: 4, durationMs: 7_200_000, commandMs: 300_000 }),
});
export type ExecutionProfile = keyof typeof PROFILES;
// Decide once at the start of the turn. An isolated tool result or a
// provider response cannot downgrade the effort for subsequent repairs.
export function flashEffort(prompt:string, verification:string, requests:number, goals?:number) {
  return requests===PROFILES.deep.requests || !!verification || (goals??0)>1 || prompt.length>180 ||
    /截图|看图改|复杂|分析|架构|重构|跨文件|多文件|调试|修复|排查|测试|纠错|验证|继续|迁移|性能|\b(?:analy[sz]e|debug|investigate|refactor|repair|fix|tests?|verify|migrate|screenshot|continue|resume)\b/i.test(prompt)
    ? "high" : "none";
}
export const TASK_START_MICROS = 250_000;
export function taskHeadroom(limit: number, committed: number, firstStepMicros = 0) {
  const available = Math.max(0, Math.round(limit * 1e6) - Math.round(committed * 1e6));
  const minimum = TASK_START_MICROS + firstStepMicros;
  return { available, minimum, missing: Math.max(0, minimum - available) };
}
export const PROFILE_NAMES = { quick: "快速", standard: "标准", deep: "深度" } as const;
export function validProfile(value: unknown): value is ExecutionProfile {
  return typeof value === "string" && Object.hasOwn(PROFILES, value);
}
export function checkedLimits(value: ExecutionLimits): ExecutionLimits {
  const matched = [LEGACY, ...Object.values(PROFILES)].find(item => JSON.stringify(item) === JSON.stringify(value));
  if (!matched) throw new Error("TASK_LIMITS_INVALID");
  return matched;
}
