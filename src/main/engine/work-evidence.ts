import { createHash } from "node:crypto";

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

export class WorkEvidence {
  private verified: string | undefined;
  private repeatKey = "";
  private repeatCount = 0;
  private failed = false;
  private reads: string[] = [];
  private lastExit: number | undefined;
  private retries = 0;
  private lastRetryAt = -1;
  private patched = false;
  private checkFailed = false;
  private lastCheckedPatch: string | undefined;
  private checkedCount = 0;
  private readonly seen = new Set<string>();
  constructor(private readonly verify: string, private readonly revision: () => Promise<string>,
    private readonly regions: readonly string[] = [], baseline?: string) {
    if (baseline) this.seen.add(baseline);
  }

  async record(command: string | undefined, passed: boolean, output: string, exitCode?: number | null, fileChange = false) {
    const read = !!command && simpleRead(command) && command !== this.verify;
    const fingerprint = (read || command && !passed) ? createHash("sha256").update(JSON.stringify([command, passed, output])).digest("hex") : "";
    this.repeatCount = fingerprint && fingerprint === this.repeatKey ? this.repeatCount + 1 : Number(!!fingerprint);
    this.repeatKey = fingerprint;
    this.failed = !passed;
    if (read && passed) {
      this.reads.push(fingerprint);
      if (this.reads.length > 12) this.reads.shift();
    } else this.reads = [];
    if (this.verify && command === this.verify) this.lastExit = Number.isSafeInteger(exitCode) ? exitCode! : undefined;
    if (this.regional) {
      if (fileChange && passed) { this.patched = true; this.checkFailed = false; }
      if (this.patched && command === this.verify) this.checkFailed = !passed || exitCode !== 0;
    }
    if (!this.verify || !passed || !command || command !== this.verify && !read) {
      this.verified = undefined;
      return false;
    }
    if (!this.verified && read) return false;
    const previous = this.verified;
    this.verified = undefined;
    const current = await this.revision();
    if (command === this.verify || previous === current) this.verified = current;
    if (this.regional && command === this.verify && exitCode === 0) {
      if (this.patched && !this.seen.has(current)) {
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
  invalidateUnless(revision: string) {
    if (!this.matches(revision)) this.verified = undefined;
  }
  takeTruncationRetry() {
    // No credit from a retry, a read, a baseline, a repeat check or a revert.
    if (this.retries >= (this.regional ? 3 : 1) || this.lastRetryAt === this.checkpoints) return false;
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
    for (let width = 2; width <= 4 && width * copies <= this.reads.length; width++) {
      const tail = this.reads.slice(-width * copies);
      if (new Set(tail).size > 1 && tail.every((key, i) => key === tail[i % width])) return true;
    }
    return false;
  }
  get stalled() { return this.repeatCount >= (this.failed ? 2 : 4) || this.repeatsCycle(3); }
  get guidance() {
    if (this.stalled) return "Repeated identical operations produced no progress. Stop and explain what remains blocked.";
    if (this.repeatsCycle(2)) return "You repeated a sequence of reads with unchanged outputs. Use the evidence already obtained. Address the next unmet requirement, verify, or report the specific blocker.";
    return this.repeatCount >= 2 ? "Identical reads returned unchanged data. Use the existing result and switch strategy now." : "";
  }
}
