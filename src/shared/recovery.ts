import { isProvider, providerProfile, type ProviderId } from "./providers.js";

export const recoveryCodes = ["TASK_RECORD_MISSING", "TASK_RECORD_INVALID", "TASK_IDENTITY_MISMATCH", "TASK_PATH_REFUSED", "TASK_MODEL_MISMATCH", "OUTCOME_MISSING", "OUTCOME_INVALID", "IDENTITY_MISSING", "IDENTITY_MISMATCH", "APPLY_RECORD_INVALID", "ORIGINAL_APPLICATION_RECORDED", "REVIEW_REOPEN_REQUIRED", "PROCESS_END_UNPROVEN", "LOCK_OWNER_UNVERIFIED", "HISTORY_UNAVAILABLE", "HISTORY_MATCHED", "NOT_STARTED_RECORDED", "NOT_STARTED_PROVEN", "EVIDENCE_CHANGED"] as const;
export type RecoveryCode = typeof recoveryCodes[number];
export type RecoveryReport = {
  version: 1; id: string; chatId: string; projectId: string; provider: ProviderId; model: string;
  checkedAt: string; evidenceHash: string;
  records: "verified" | "missing" | "inconsistent";
  processes: "recorded-ended" | "recorded-not-started" | "proven-not-started" | "unknown";
  activity: "current-coordinator" | "pid-present-unverified" | "pid-absent" | "unknown" | "not-recorded";
  history: "not-checked" | "unavailable" | "completed" | "failed" | "interrupted" | "not-started";
  files: "never-applied" | "closed" | "review-pending" | "application-recorded" | "unknown";
  lock: "held" | "absent" | "unknown";
  nextAction: "keep-records" | "reopen-review" | "abandon-isolated";
  codes: RecoveryCode[];
};

export function validRecoveryReport(value: unknown): value is RecoveryReport {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>, id = (v: unknown) => typeof v === "string" && /^[a-f0-9-]{36}$/.test(v);
  const fields = ["version", "id", "chatId", "projectId", "provider", "model", "checkedAt", "evidenceHash", "records", "processes", "activity", "history", "files", "lock", "nextAction", "codes"];
  return Object.keys(r).length === fields.length && fields.every(field => Object.hasOwn(r, field)) && r.version === 1 && id(r.id) && id(r.chatId) && id(r.projectId) && isProvider(r.provider) && r.model === providerProfile(r.provider).id &&
    typeof r.checkedAt === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(r.checkedAt) && Number.isFinite(Date.parse(r.checkedAt)) &&
    typeof r.evidenceHash === "string" && /^[a-f0-9]{64}$/.test(r.evidenceHash) &&
    ["verified", "missing", "inconsistent"].includes(String(r.records)) && ["recorded-ended", "recorded-not-started", "proven-not-started", "unknown"].includes(String(r.processes)) &&
    ["current-coordinator", "pid-present-unverified", "pid-absent", "unknown", "not-recorded"].includes(String(r.activity)) &&
    ["not-checked", "unavailable", "completed", "failed", "interrupted", "not-started"].includes(String(r.history)) &&
    ["never-applied", "closed", "review-pending", "application-recorded", "unknown"].includes(String(r.files)) && ["held", "absent", "unknown"].includes(String(r.lock)) &&
    ["keep-records", "reopen-review", "abandon-isolated"].includes(String(r.nextAction)) && Array.isArray(r.codes) && r.codes.length <= recoveryCodes.length &&
    new Set(r.codes).size === r.codes.length && r.codes.every(code => typeof code === "string" && (recoveryCodes as readonly string[]).includes(code));
}
