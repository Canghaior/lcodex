import { createHash } from "node:crypto";
import type { TaskPhase } from "../../shared/task-plan.js";

type FileEntry = { relative: string; sha256: string };
export function revisionOf(files: FileEntry[], marker: string) {
  const entries = files.filter(file => file.relative !== marker)
    .map(file => JSON.stringify([file.relative, file.sha256])).sort();
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

// This classification grants no execution rights. Even an apparent read
// needs a matching protected file snapshot before it can retain a pass.
function simpleRead(cmd: string) {
  return /^(?:Get-Content|Get-ChildItem|Select-String|Get-Item)(?: +[\p{L}\p{N}_.\\/: '"-]+)?$/iu.test(cmd);
}

// Only classify diagnostics locally. The raw tool result and its exit status
// remain authoritative. Timing noise should not look like a new assertion.
function nodeFailure(command:string,output:string) {
  if(!/^node(?:\.exe)? --test(?:\s|;|$)/i.test(command))return;
  const plain=output.replace(/\r\n/g,"\n").replace(/\x1b\[[\d;]*m/g,"");
  const counts=(label:string)=>{
    const lines=plain.split("\n").filter(s=>s.startsWith("ℹ "+label+" ")||s.startsWith("# "+label+" "));
    if(lines.length!==1)return NaN;
    const match=/^.{1} \w+ (\d{1,7})$/.exec(lines[0]!);
    return match?Number(match[1]):NaN;
  };
  const tests=counts("tests"),pass=counts("pass"),fail=counts("fail");
  if(!fail || tests!==pass+fail || ["skipped","cancelled","todo"].some(k=>counts(k)!==0))return;
  const stable=plain.replace(/^(?:[ℹ#] duration_ms | {2,}duration_ms: )\d+(?:\.\d+)?$/gm,"[elapsed]")
    .replace(/^([✔✖▶] .{1,512}) \(\d+(?:\.\d+)?ms\)$/gm,"$1");
  return {tests,fail,stable};
}

export class WorkEvidence {
  private verified: string | undefined;
  private repeatKey = "";
  private repeatCount = 0;
  private failed = false;
  private diagnostics: string[] = [];
  private inspected = false;
  private edited = false;
  private checked = false;
  private needsRepair = false;
  get phase(): TaskPhase {
    if (this.verify && !this.checked && !this.edited) return "baseline";
    if (this.needsRepair) return "repair";
    if (this.edited && this.verify) return this.verified ? "review" : "verify";
    return this.inspected || this.edited ? "edit" : "inspect";
  }
  private beforePatch = false;
  get baselineRecorded() { return this.beforePatch; }
  get failedAfterPatch() {
    return this.verifiedRetries && this.patched && this.checkFailed && this.needsRepair && this.lastExit===1 && !this.stalled;
  }
  private lastExit: number | undefined;
  private retries = 0;
  private readonly corrections = new Set<"patch"|"batch"|"omission">();
  claimCorrection(reason: "patch"|"batch"|"omission") {
    if (this.corrections.has(reason)) return false;
    this.corrections.add(reason);
    return true;
  }
  private lastRetryAt = -1;
  private patched = false;
  private checkFailed = false;
  private lastCheckedPatch: string | undefined;
  private checkedCount = 0;
  private readonly seen = new Set<string>();
  private readonly verifiedRetries: boolean;
  private firstFailure?: string;
  private baselineCounts: {tests:number;fail:number} | undefined;
  private failureKind: "baseline" | "changed" | "same" | "partial" | undefined;
  constructor(private readonly verify: string, private readonly revision: () => Promise<string>,
    private readonly regions: readonly string[] = [], baseline?: string) {
    if (baseline) this.seen.add(baseline);
    this.verifiedRetries=!!baseline && !!verify;
  }

  async record(command: string | undefined, passed: boolean, output: string, exitCode?: number | null, fileChange = false) {
    const read = !!command && simpleRead(command) && command !== this.verify;
    if (read && passed) this.inspected = true;
    if (fileChange && passed) { this.edited = true; this.needsRepair = false; }
    if (this.verify && command === this.verify && Number.isSafeInteger(exitCode)) {
      if(!this.edited && (exitCode===0 || exitCode===1))this.beforePatch=true;
      this.checked = true;
      this.needsRepair = this.edited && (!passed || exitCode !== 0);
    }
    const node=command && command===this.verify && !passed ? nodeFailure(command,output) : undefined;
    const fingerprint = (read || command && !passed) ? createHash("sha256").update(JSON.stringify([command, passed, exitCode, node?.stable??output])).digest("hex") : "";
    this.repeatCount = fingerprint && fingerprint === this.repeatKey ? this.repeatCount + 1 : Number(!!fingerprint);
    this.repeatKey = fingerprint;
    this.failed = !passed;
    // A model can alternate an unchanged failing check with the same reads
    // forever without repeating any single operation consecutively.
    const failedCheck = !!command && command === this.verify && !passed &&
      Number.isSafeInteger(exitCode) && exitCode !== 0;
    if (!fileChange && (read && passed || failedCheck)) {
      this.diagnostics.push((failedCheck ? "check:" : "read:") + fingerprint);
      if (this.diagnostics.length > 12) this.diagnostics.shift();
    } else this.diagnostics = [];
    if (this.verify && command === this.verify) {
      this.lastExit = Number.isSafeInteger(exitCode) ? exitCode! : undefined;
      if (!passed || exitCode != null && exitCode !== 0) {
        // Classify locally. Never add command output to gateway instructions.
        const digest=createHash("sha256").update(JSON.stringify([exitCode,node?.stable??output])).digest("hex");
        if(!this.patched && !this.checkedCount && !this.firstFailure){
          this.firstFailure=digest;
          if(node)this.baselineCounts={tests:node.tests,fail:node.fail};
        }
        this.failureKind=!this.patched && !this.checkedCount?"baseline":this.firstFailure===digest?"same":
          node && this.baselineCounts?.tests===node.tests && node.fail<this.baselineCounts.fail?"partial":"changed";
      } else this.failureKind=undefined;
    }
    if (this.regional || this.verifiedRetries) {
      if (fileChange && passed) { this.patched = true; this.checkFailed = false; this.failureKind=undefined; }
      if (this.patched && command === this.verify && (!passed || exitCode !== 0)) this.checkFailed = true;
    }
    if (!this.verify || !passed || !command || command !== this.verify && !read ||
        command === this.verify && exitCode != null && exitCode !== 0) {
      this.verified = undefined;
      return false;
    }
    if (!this.verified && read) return false;
    const previous = this.verified;
    this.verified = undefined;
    const current = await this.revision();
    if (command === this.verify || previous === current) this.verified = current;
    if ((this.regional || this.verifiedRetries) && command === this.verify && exitCode === 0) {
      if (this.patched && !this.checkFailed && !this.seen.has(current)) {
        this.lastCheckedPatch = current;
        this.checkedCount++;
      }
      this.seen.add(current);
      this.patched = false;
    }
    return read && !!this.verified;
  }

  matches(revision: string) { return this.verified === revision; }
  // Only the same live task owns this object. A new task or cold restart
  // cannot import a verification or issue another request through it.
  get verification() { return { lastExit: this.lastExit, current: !!this.verified }; }
  get currentPatchVerified() {
    return this.lastExit===0 && !!this.verified && this.verified===this.lastCheckedPatch;
  }
  invalidateUnless(revision: string) {
    if (!this.matches(revision)) this.verified = undefined;
  }
  takeTruncationRetry() {
    // No credit from a retry, a read, a baseline, a repeat check or a revert.
    if (this.retries >= (this.regional ? 3 : this.verifiedRetries ? 2 : 1) || this.lastRetryAt === this.checkpoints) return false;
    if (this.retries && (!this.verified || this.verified !== this.lastCheckedPatch)) return false;
    this.lastRetryAt = this.checkpoints;
    this.retries++;
    return true;
  }
  get regional() { return this.regions.length > 0; }
  get checkpoints() { return this.checkedCount; }
  regionGuidance(recovering: boolean, capacity: number) {
    if (!this.regional || capacity <= 0) return "";
    const focus = this.regions[this.checkpoints];
    return [
      `Screenshot task. Distinct edited revisions passing the configured check: ${this.checkpoints}. These do not establish visual fidelity. Skip unrelated or already handled areas.`,
      this.patched && this.verify ? this.checkFailed
        ? "Compare the failing check with baseline. Repair the smallest implicated change before moving on. Do not blindly rerun."
        : "Check this patch now with the exact configured command before any further edits." :
      !this.verify ? "Inspect each local change against its measured bounds. No configured verification is available." :
      capacity < 2 ? "Leave the remaining call for verification if needed." :
      focus ? "Suggested focus if still needed: " + focus + ". Check earlier regions for regressions." :
      "Reconcile remaining scope and narrow-screen overflow against actual evidence. Report unverified areas.",
      recovering ? "Keep reasoning short. If editing, reduce the change to one CSS rule or a single minimal hunk. No full files, code fences or plan." : ""
    ].filter(Boolean).join(" ");
  }
  private repeatsCycle(copies: number) {
    for (let width = 2; width <= 4 && width * copies <= this.diagnostics.length; width++) {
      const tail = this.diagnostics.slice(-width * copies);
      if (new Set(tail).size > 1 && tail.some(key => key.startsWith("read:")) &&
          tail.every((key, i) => key === tail[i % width])) {
        return tail.some(key => key.startsWith("check:")) ? "checks" : "reads";
      }
    }
    return undefined;
  }
  get stalled() { return this.repeatCount >= (this.failed ? 2 : 4) || !!this.repeatsCycle(3); }
  get guidance() {
    if (this.stalled) return "Repeated identical operations produced no progress. Stop and explain what remains blocked.";
    const cycle = this.repeatsCycle(2);
    if (cycle === "checks") return "You repeated a sequence of reads and failed checks without new evidence. Trace a different dependency or make a targeted repair before testing again. Keep assertions intact. If blocked, explain why.";
    if(this.failureKind==="same")return "The baseline failure persists after editing. Check which implementation the failing test actually loads. Trace its imports before trying another patch. Do not weaken assertions.";
    if(this.failureKind==="partial")return "Fewer tests are failing, but verification still fails. Preserve working fixes. Trace the remaining failing assertion to its entry point and implementation. Repair that path and rerun the full configured test without changing assertions.";
    if(this.failureKind==="changed")return "Verification failed with different output or no failing baseline. Check the first failing assertion and your recent diff for a regression. Isolate the cause, fix it, then run the configured check again.";
    if(this.failureKind==="baseline")return "Record the baseline failure separately. Locate the failing assertion and the implementation under test. Do not rerun unchanged checks or modify tests to hide failures.";
    if (cycle === "reads") return "You repeated a sequence of reads with unchanged outputs. Use the evidence already obtained. Address the next unmet requirement, verify, or report the specific blocker.";
    return this.repeatCount >= 2 ? "Identical reads returned unchanged data. Use the existing result and switch strategy now." : "";
  }
}
