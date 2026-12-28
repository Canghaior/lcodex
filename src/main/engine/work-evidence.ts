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
  private retriedTruncation = false;
  constructor(private readonly verify: string, private readonly revision: () => Promise<string>) {}

  async record(command: string | undefined, passed: boolean, output: string, exitCode?: number | null) {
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
    if (!this.verify || !passed || !command || command !== this.verify && !read) {
      this.verified = undefined;
      return false;
    }
    if (!this.verified && read) return false;
    const previous = this.verified;
    this.verified = undefined;
    const current = await this.revision();
    if (command === this.verify || previous === current) this.verified = current;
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
    if (this.retriedTruncation) return false;
    this.retriedTruncation = true;
    return true;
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
