import { appendFileSync, closeSync, constants, existsSync, fstatSync, fsyncSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { privatePath, readPrivate } from "./private-files.js";

// Integer millionths avoid floating-point accumulation. Legacy ledgers are CNY.
// USD is explicitly tagged and cannot be opened as a legacy development ledger.
export type BudgetCurrency = "CNY" | "USD";
export const P1_LIMITS = { totalMicros: 10_000_000, trialMicros: 1_000_000, requestsPerTrial: 8 } as const;
export const DEVELOPMENT_CEILING = 30_000_000;
const approval = "deepseek-development-20261229-30-cny";
import { PROFILES } from "../src/shared/execution.js";
export type BudgetLimits = { totalMicros: number; trialMicros: number; requestsPerTrial: number };
export type BudgetScope = "development" | "personal";
export type DevelopmentStart = Readonly<{ identity: string; requests: number; committedMicros: number }>;
type Entry =
  | { type: "init"; version: 1 | 2 | 3; limits: BudgetLimits; scope?: BudgetScope; currency?: BudgetCurrency }
  | { type: "limits"; limits: BudgetLimits }
  | { type:"development-ceiling"; decision:string; totalMicros:number; requests:number; committedMicros:number }
  | { type: "amount-cap-disabled" | "flash-amount-cap-disabled" }
  | { type: "desktop-profile"; trial: string; requests: number }
  | { type: "authorize-trial"; trial: string; limitMicros: number; decision: string }
  | { type: "reserve"; id: string; trial: string; maxMicros: number }
  | { type: "settle"; id: string; actualMicros: number }
  | { type: "account-unknown"; id: string };
type Request = { trial: string; maxMicros: number; actualMicros?: number; unknownAccounted?: boolean };

function natural(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code);
}

function addMicros(left: number, right: number): number {
  const result = left + right;
  check(natural(left) && natural(right) && natural(result), "BUDGET_PRECISION_LIMIT");
  return result;
}

export class BudgetLedger {
  private lockFd: number;
  private lockContents: string;
  private journalFd: number | undefined;
  private journalPath = "";
  private journalIdentity = "";
  private closed = false;
  private poisoned = false;
  private requests = new Map<string, Request>();
  private profiles = new Map<string, number>();
  private trialAuthorizations = new Map<string, { limitMicros: number; decision: string }>();
  private currentLimits: BudgetLimits = { ...P1_LIMITS };
  private amountCapDisabled = false;
  private experiment?: DevelopmentStart & {heldRequests:number;heldMicros:number};

  static validLimits(limits: BudgetLimits): boolean {
    return natural(limits.totalMicros) && limits.totalMicros >= 250_000 && limits.totalMicros <= 1_000_000_000 &&
      natural(limits.trialMicros) && limits.trialMicros >= 250_000 && limits.trialMicros <= limits.totalMicros && limits.requestsPerTrial === 8;
  }

  // Explicit one-time initialization. Opening or retrying never creates a missing ledger.
  static initialize(file: string, limits: BudgetLimits = P1_LIMITS, scope: BudgetScope = "development", currency: BudgetCurrency = "CNY"): void {
    check(currency === "CNY" || currency === "USD" && scope === "personal", "BUDGET_CURRENCY_MISMATCH");
    check(BudgetLedger.validLimits(limits) && (scope === "personal" || JSON.stringify(limits) === JSON.stringify(P1_LIMITS)), "BUDGET_WRONG_LIMITS");
    privatePath(path.dirname(file), path.basename(file));
    const fd = openSync(file, "wx", 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(currency === "USD" ? { type: "init", version: 3, scope, currency, limits } : scope === "development" ? { type: "init", version: 1, limits } : { type: "init", version: 2, scope, limits })}\n`);
      fsyncSync(fd);
    } finally { closeSync(fd); }
  }

  constructor(private file: string, readonly scope: BudgetScope = "development", readonly currency: BudgetCurrency = "CNY") {
    check(existsSync(file), "BUDGET_LEDGER_MISSING");
    privatePath(path.dirname(file), path.basename(file));
    privatePath(path.dirname(file), path.basename(file) + ".lock");
    this.lockFd = openSync(`${file}.lock`, "wx", 0o600);
    this.lockContents = JSON.stringify({ version: 1, pid: process.pid, token: randomUUID() });
    try {
      writeFileSync(this.lockFd, this.lockContents); fsyncSync(this.lockFd);
      const journal = privatePath(path.dirname(file), path.basename(file));
      this.journalPath = realpathSync(journal);
      this.journalFd = openSync(journal, constants.O_RDONLY);
      this.journalIdentity = this.fingerprint(this.journalFd);
      const maxBytes = 32 * 1024 * 1024;
      check(fstatSync(this.journalFd).size <= maxBytes, "BUDGET_CORRUPT");
      const contents = readFileSync(this.journalFd, "utf8");
      check(Buffer.byteLength(contents) <= maxBytes, "BUDGET_CORRUPT");
      this.identity();
      check(contents.endsWith("\n"), "BUDGET_CORRUPT");
      const lines = contents.trimEnd().split("\n");
      const init = JSON.parse(lines.shift() ?? "null") as Record<string, unknown> | null;
      check(init?.type === "init" && (currency === "USD"
        ? scope === "personal" && init.version === 3 && init.scope === "personal" && init.currency === "USD"
        : currency === "CNY" && init.currency === undefined && (scope === "development" ? init.version === 1 && JSON.stringify(init.limits) === JSON.stringify(P1_LIMITS) : init.version === 2 && init.scope === "personal")), "BUDGET_WRONG_LIMITS");
      check(init.limits && BudgetLedger.validLimits(init.limits as BudgetLimits), "BUDGET_WRONG_LIMITS");
      this.currentLimits = { ...(init.limits as BudgetLimits) };
      for (const line of lines) this.replay(JSON.parse(line));
    } catch {
      this.close();
      throw new Error("BUDGET_CORRUPT");
    }
  }

  private replay(entry: Entry): void {
    check(entry && typeof entry === "object" && typeof entry.type === "string", "BUDGET_CORRUPT");
    if(entry.type==="development-ceiling"){
      this.checkCeiling(entry);
      this.currentLimits.totalMicros=DEVELOPMENT_CEILING;
    } else if (entry.type === "limits") {
      check(this.scope === "personal" && this.acceptsLimits(entry.limits), "BUDGET_WRONG_LIMITS");
      this.currentLimits = { ...entry.limits };
      this.amountCapDisabled = false;
    } else if (entry.type === "amount-cap-disabled" || entry.type === "flash-amount-cap-disabled") {
      const currency = entry.type === "flash-amount-cap-disabled" ? "CNY" : "USD";
      check(this.scope === "personal" && this.currency === currency && Object.keys(entry).length === 1, "BUDGET_CORRUPT");
      this.amountCapDisabled = true;
    } else if (entry.type === "desktop-profile") {
      check(Object.keys(entry).length === 3, "BUDGET_CORRUPT");
      this.checkProfile(entry.trial, entry.requests);
      this.profiles.set(entry.trial, entry.requests);
    } else if (entry.type === "authorize-trial") {
      this.checkTrialAuthorization(entry.trial, entry.limitMicros, entry.decision);
      this.trialAuthorizations.set(entry.trial, { limitMicros: entry.limitMicros, decision: entry.decision });
    } else if (entry.type === "reserve") {
      check(typeof entry.id === "string" && !this.requests.has(entry.id) && typeof entry.trial === "string" &&
        /^[a-z0-9-]{1,64}$/.test(entry.trial) && natural(entry.maxMicros) && entry.maxMicros > 0, "BUDGET_CORRUPT");
      // A persisted reservation must have satisfied the limits at its point in history.
      this.checkReservation(entry.trial, entry.maxMicros);
      this.requests.set(entry.id, { trial: entry.trial, maxMicros: entry.maxMicros });
    } else if (entry.type === "settle") {
      const request = this.requests.get(entry.id);
      check(request && request.actualMicros === undefined && !request.unknownAccounted && natural(entry.actualMicros), "BUDGET_CORRUPT");
      this.checkSettlementPrecision(request, entry.actualMicros);
      request.actualMicros = entry.actualMicros;
    } else if (entry.type === "account-unknown") {
      const request = this.requests.get(entry.id);
      check(request && request.actualMicros === undefined && !request.unknownAccounted, "BUDGET_CORRUPT");
      request.unknownAccounted = true;
    } else throw new Error("BUDGET_CORRUPT");
  }

  summary() {
    let committedMicros = 0;
    let estimatedMicros = 0;
    let pending = 0;
    let overrun = false;
    let unknownMicros = 0;
    for (const request of this.requests.values()) {
      committedMicros = addMicros(committedMicros, request.actualMicros ?? request.maxMicros);
      estimatedMicros = addMicros(estimatedMicros, request.actualMicros ?? 0);
      if (request.actualMicros === undefined && !request.unknownAccounted) pending++;
      if (request.unknownAccounted) unknownMicros = addMicros(unknownMicros, request.maxMicros);
      if (request.actualMicros !== undefined && request.actualMicros > request.maxMicros) overrun = true;
    }
    return { committedMicros, estimatedMicros, unknownMicros, pending, overrun, requests: this.requests.size };
  }
  limits() { return { ...this.currentLimits }; }
  private checkCeiling(event:Extract<Entry,{type:"development-ceiling"}>){
    const now=this.summary();
    check(!this.closed && !this.poisoned && !this.experiment && this.scope==="development" && this.currency==="CNY" &&
      this.currentLimits.totalMicros===P1_LIMITS.totalMicros && !now.pending && !now.overrun &&
      event.decision===approval && event.totalMicros===DEVELOPMENT_CEILING &&
      event.requests===now.requests && event.committedMicros===now.committedMicros &&
      Object.keys(event).length===5,"BUDGET_CEILING_REFUSED");
  }
  // Supervisor only. No IPC command, no automatic migration on open.
  approveDevelopmentCeiling(expected:DevelopmentStart){
    check(expected.identity===this.identity(),"BUDGET_CEILING_REFUSED");
    const entry={type:"development-ceiling" as const,decision:approval,totalMicros:DEVELOPMENT_CEILING,
      requests:expected.requests,committedMicros:expected.committedMicros};
    this.checkCeiling(entry);
    this.append(entry);
    this.currentLimits.totalMicros=DEVELOPMENT_CEILING;
  }
  amountUncapped(): boolean { return this.amountCapDisabled; }
  disableAmountCap(currency: BudgetCurrency = "USD"): void {
    check(!this.closed && !this.poisoned && this.scope === "personal" && this.currency === currency, "BUDGET_CONFIGURATION_REFUSED");
    // Even an idempotent call must not accept a replaced ledger as this one.
    this.identity();
    if (this.amountCapDisabled) return;
    this.append({ type: currency === "CNY" ? "flash-amount-cap-disabled" : "amount-cap-disabled" });
    this.amountCapDisabled = true;
  }
  identity() {
    check(!this.closed && !this.poisoned, "BUDGET_CLOSED");
    closeSync(this.openBoundJournal(constants.O_RDONLY));
    return this.journalIdentity;
  }
  // A development experiment can span separate vision and coding trial IDs.
  // This extra ceiling can only tighten reservations, never release prior use.
  restrictExperiment(start: DevelopmentStart, heldRequests=0, heldMicros=0) {
    const now=this.summary();
    check(!this.experiment && this.scope==="development" && start.identity===this.identity() &&
      natural(start.requests) && natural(start.committedMicros) && start.requests<=now.requests &&
      start.committedMicros<=now.committedMicros,"BUDGET_EXPERIMENT_INVALID");
    check(natural(heldRequests) && heldRequests<this.currentLimits.requestsPerTrial &&
      natural(heldMicros) && heldMicros<this.currentLimits.trialMicros,"BUDGET_EXPERIMENT_INVALID");
    // A later phase can reopen the same experiment without this hold. It
    // still counts every reservation and settlement since the original start.
    this.experiment={...start,heldRequests,heldMicros};
  }
  trialUsage(trial: string) {
    const requests = [...this.requests.values()].filter(item => item.trial === trial);
    const used = requests.reduce((total,item)=>addMicros(total,item.actualMicros ?? item.maxMicros),0);
    const now=this.summary();
    let available = Math.min(this.trialLimit(trial)-used, this.currentLimits.totalMicros-now.committedMicros);
    let requestCap=this.profiles.get(trial) ?? this.currentLimits.requestsPerTrial;
    if(this.experiment){
      available=Math.min(available,this.currentLimits.trialMicros-this.experiment.heldMicros-(now.committedMicros-this.experiment.committedMicros));
      requestCap=Math.min(requestCap,requests.length+this.currentLimits.requestsPerTrial-this.experiment.heldRequests-(now.requests-this.experiment.requests));
    }
    return { used, available: this.amountCapDisabled ? null : Math.max(0,available), requestCap:Math.max(0,requestCap) };
  }
  trialLimit(trial: string) {
    if(this.scope==="development" && this.currentLimits.totalMicros===DEVELOPMENT_CEILING)return this.currentLimits.trialMicros;
    return this.trialAuthorizations.get(trial)?.limitMicros ?? this.currentLimits.trialMicros;
  }
  pendingRequests() { return [...this.requests.entries()].filter(([, request]) => request.actualMicros === undefined && !request.unknownAccounted).map(([id, request]) => ({ id, maxMicros: request.maxMicros })); }
  private acceptsLimits(limits: BudgetLimits) {
    // Turning a cap back on must always be available. A cap already reached by
    // uncapped history is immediately exhausted, without rewriting that history.
    return BudgetLedger.validLimits(limits) && (this.amountCapDisabled || limits.totalMicros >= this.summary().committedMicros);
  }
  configure(limits: BudgetLimits) {
    check(!this.closed && !this.poisoned && this.scope === "personal", "BUDGET_CONFIGURATION_REFUSED");
    const next = { ...limits };
    check(this.acceptsLimits(next), "BUDGET_WRONG_LIMITS");
    // One durable limits event restores bounded mode. Earlier reservations are
    // replayed under the policy that applied when each event was committed.
    this.append({ type: "limits", limits: next });
    this.currentLimits = next; this.amountCapDisabled = false;
  }

  private checkTrialAuthorization(trial: string, limitMicros: number, decision: string) {
    check(this.currentLimits.totalMicros!==DEVELOPMENT_CEILING,"BUDGET_AUTHORIZATION_REFUSED");
    check(!this.closed && !this.poisoned && this.scope === "development", "BUDGET_AUTHORIZATION_REFUSED");
    check(typeof trial === "string" && typeof decision === "string" &&
      /^[a-z0-9-]{1,64}$/.test(trial) && /^[a-z0-9-]{1,96}$/.test(decision) &&
      natural(limitMicros) && limitMicros > this.currentLimits.trialMicros &&
      limitMicros <= this.currentLimits.totalMicros, "BUDGET_AUTHORIZATION_INVALID");
    check(!this.trialAuthorizations.has(trial) && ![...this.trialAuthorizations.values()].some(item => item.decision === decision) &&
      ![...this.requests.values()].some(item => item.trial === trial), "BUDGET_AUTHORIZATION_REUSED");
    const state = this.summary();
    check(state.pending === 0 && !state.overrun, "BUDGET_PENDING_RECONCILIATION");
  }

  // Supervisor-only, after explicit user approval. Not exposed by desktop IPC
  // or model tools. A decision authorizes one new trial; neither global cost,
  // request counts, previous trial limits nor historical usage are reset.
  authorizeDevelopmentTrial(trial: string, limitMicros: number, decision: string) {
    this.checkTrialAuthorization(trial, limitMicros, decision);
    this.append({ type: "authorize-trial", trial, limitMicros, decision });
    this.trialAuthorizations.set(trial, { limitMicros, decision });
  }

  // Append once, before the first reservation. Amount ceilings and old trials
  // remain independent, including the one-off development authorization.
  private checkProfile(trial: string, requests: number) {
    check(this.scope === "personal" && !this.closed && !this.poisoned &&
      typeof trial === "string" && /^desktop-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(trial) &&
      Object.values(PROFILES).some(profile => profile.requests === requests) &&
      !this.profiles.has(trial) && ![...this.requests.values()].some(item => item.trial === trial),
      "BUDGET_PROFILE_REFUSED");
  }

  bindProfile(trial: string, requests: number) {
    this.checkProfile(trial, requests);
    this.append({ type: "desktop-profile", trial, requests });
    this.profiles.set(trial, requests);
  }

  // Read-only preflight. reserve() always repeats this check before committing.
  checkReservation(trial: string, maxMicros: number): void {
    check(!this.closed && !this.poisoned, "BUDGET_CLOSED");
    check(/^[a-z0-9-]{1,64}$/.test(trial) && natural(maxMicros) && maxMicros > 0, "BUDGET_INVALID_RESERVATION");
    const state = this.summary();
    check(!state.overrun, "BUDGET_ESTIMATE_OVERRUN");
    check(state.pending === 0, "BUDGET_PENDING_RECONCILIATION");
    if(this.experiment){
      check(state.requests-this.experiment.requests<this.currentLimits.requestsPerTrial-this.experiment.heldRequests,"BUDGET_REQUEST_LIMIT");
      check(addMicros(state.committedMicros-this.experiment.committedMicros,maxMicros)<=this.currentLimits.trialMicros-this.experiment.heldMicros,"BUDGET_TRIAL_LIMIT");
    }
    const trialRequests = [...this.requests.values()].filter((item) => item.trial === trial);
    check(trialRequests.length < (this.profiles.get(trial) ?? this.currentLimits.requestsPerTrial), "BUDGET_REQUEST_LIMIT");
    const trialCost = trialRequests.reduce((sum, item) => addMicros(sum, item.actualMicros ?? item.maxMicros), 0);
    const totalWithReservation = addMicros(state.committedMicros, maxMicros), trialWithReservation = addMicros(trialCost, maxMicros);
    if (!this.amountCapDisabled) {
      check(totalWithReservation <= this.currentLimits.totalMicros, "BUDGET_TOTAL_LIMIT");
      check(trialWithReservation <= this.trialLimit(trial), "BUDGET_TRIAL_LIMIT");
    }
  }

  reserve(trial: string, maxMicros: number): string {
    this.checkReservation(trial, maxMicros);
    const id = randomUUID();
    this.append({ type: "reserve", id, trial, maxMicros });
    this.requests.set(id, { trial, maxMicros });
    return id;
  }

  settle(id: string, actualMicros: number): void {
    check(!this.closed && !this.poisoned, "BUDGET_CLOSED");
    const request = this.requests.get(id);
    check(request && request.actualMicros === undefined && !request.unknownAccounted && natural(actualMicros), "BUDGET_INVALID_SETTLEMENT");
    this.checkSettlementPrecision(request, actualMicros);
    // An estimate overrun is recorded truthfully, and blocks all further requests.
    this.append({ type: "settle", id, actualMicros });
    request.actualMicros = actualMicros;
  }

  private checkSettlementPrecision(request: Request, actualMicros: number): void {
    const state = this.summary();
    addMicros(state.committedMicros - request.maxMicros, actualMicros);
    addMicros(state.estimatedMicros, actualMicros);
  }

  // Explicit supervisor reconciliation only: permanently charge the full validated upper
  // reservation to both budgets. Usage stays unknown; this is not a claim of zero cost or a bill.
  accountUnknown(id: string): void {
    check(!this.closed && !this.poisoned, "BUDGET_CLOSED");
    const request = this.requests.get(id);
    check(request && request.actualMicros === undefined && !request.unknownAccounted, "BUDGET_INVALID_RECONCILIATION");
    this.append({ type: "account-unknown", id });
    request.unknownAccounted = true;
  }

  private fingerprint(fd: number) {
    const state = fstatSync(fd, { bigint: true });
    check(state.isFile() && state.nlink === 1n, "BUDGET_LEDGER_CHANGED");
    const canonical = process.platform === "win32" ? this.journalPath.toLowerCase() : this.journalPath;
    return createHash("sha256").update(JSON.stringify([canonical, this.scope, this.currency, String(state.dev), String(state.ino), String(state.birthtimeNs)])).digest("hex");
  }

  private openBoundJournal(flags: number) {
    let fd: number | undefined;
    try {
      fd = openSync(privatePath(path.dirname(this.file), path.basename(this.file)), flags);
      check(this.fingerprint(fd) === this.journalIdentity, "BUDGET_LEDGER_CHANGED");
      return fd;
    } catch {
      if (fd !== undefined) closeSync(fd);
      this.poisoned = true;
      throw new Error("BUDGET_LEDGER_CHANGED");
    }
  }

  private append(entry: Entry): void {
    // Verify the same handle that will receive the write. If the path changes
    // after opening it, the write can only reach the original journal and the
    // second check refuses to report a successful reservation or settlement.
    const fd = this.openBoundJournal(constants.O_WRONLY | constants.O_APPEND);
    try {
      appendFileSync(fd, `${JSON.stringify(entry)}\n`);
      fsyncSync(fd); // Reservation must be durable before the caller sends any HTTP request.
      this.identity();
    } catch (error) {
      this.poisoned = true;
      throw error;
    } finally { closeSync(fd); }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      check(readPrivate(path.dirname(this.file), path.basename(this.file) + ".lock") === this.lockContents, "BUDGET_LOCK_OWNERSHIP_CHANGED");
      unlinkSync(`${this.file}.lock`);
    } finally {
      try { if (this.journalFd !== undefined) closeSync(this.journalFd); }
      finally { closeSync(this.lockFd); }
    }
  }
}
