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
  return /^(?:Get-Content|Get-ChildItem|Select-String|Get-Item)(?: +[a-zA-Z0-9_.\\/: -]+)?$/i.test(cmd);
}

export class WorkEvidence {
  private verified: string | undefined;
  private repeatKey = "";
  private repeatCount = 0;
  constructor(private readonly verify: string, private readonly revision: () => Promise<string>) {}

  async record(command: string | undefined, passed: boolean, output: string) {
    const read = !!command && simpleRead(command) && command !== this.verify;
    const fingerprint = read ? createHash("sha256").update(JSON.stringify([command, passed, output])).digest("hex") : "";
    this.repeatCount = fingerprint && fingerprint === this.repeatKey ? this.repeatCount + 1 : Number(read);
    this.repeatKey = fingerprint;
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
  get stalled() { return this.repeatCount >= 4; }
  get guidance() {
    if (this.stalled) return "Four identical reads produced no progress. Stop and explain what remains blocked.";
    return this.repeatCount >= 2 ? "Identical reads returned unchanged data. Use the existing result and switch strategy now." : "";
  }
}
