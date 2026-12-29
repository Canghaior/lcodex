import { TASK_LIMITS } from "./task-limits.js";
import { isObject } from "./rpc.js";

export function assertFinalAnswer(output: unknown) {
  if (!Array.isArray(output)) return;
  for (const item of output) if (isObject(item) && item.type === "message" && Array.isArray(item.content)) {
    const text = item.content.filter(isObject).map(part => part.type === "output_text" ? String(part.text ?? "") : "").join("");
    if (/^\s*<[\uFF5C|]+DSML[\uFF5C|]+tool_calls>/.test(text)) throw new Error("TASK_FINAL_ANSWER_INVALID");
  }
}

// Observed execution facts used to guide the existing engine loop, never a
// second scheduler or an inference from the model's own completion claims.
export class SessionProgress {
  private commands = new Map<string, string>();
  private checked = false;
  private currentVerification: number | null = null;
  private lastVerification: number | null = null;
  constructor(private readonly testCommand: string, private readonly write: boolean, private readonly policy = TASK_LIMITS, private readonly profiled = policy.requests !== TASK_LIMITS.requests) {}
  plan(id: string, command: string) { this.commands.set(id, command); }
  resumeVerification({ lastExit, current }: { lastExit: number | undefined; current: boolean }) {
    if (!this.testCommand || lastExit === undefined) return;
    this.checked = true;
    this.lastVerification = lastExit;
    this.currentVerification = current && lastExit === 0 ? 0 : null;
  }
  started() { this.currentVerification = null; }
  completed(result: { id: string; type: string; exitCode: number | null }) {
    if (this.testCommand && result.type === "commandExecution" && this.commands.get(result.id) === this.testCommand && Number.isInteger(result.exitCode)) {
      this.checked = true; this.currentVerification = result.exitCode; this.lastVerification = result.exitCode;
    } else this.currentVerification = null;
  }
  restoreVerifiedRead() {
    if (this.checked && this.lastVerification === 0) this.currentVerification = 0;
  }
  verificationOnly(request: number, remainingTools: number = this.policy.tools, remainingRounds: number = this.policy.toolRounds) {
    // Old probes and persisted v1 sessions retain their reserved final tool.
    // A new profile never removes editing tools merely because of a counter.
    return !this.profiled && this.write && !!this.testCommand && request < this.policy.requests && remainingTools > 0 && remainingRounds > 0 &&
      (request === this.policy.requests - 1 || remainingTools === 1 || remainingRounds === 1) && this.currentVerification !== 0;
  }
  instruction(request: number, remainingTools: number = this.policy.tools, remainingRounds: number = this.policy.toolRounds, regional = false) {
    const summary = request >= this.policy.requests || !remainingTools || !remainingRounds;
    const verifyOnly = this.verificationOnly(request, remainingTools, remainingRounds);
    const remaining = remainingTools && remainingRounds ? Math.max(0, this.policy.requests - request) : 0;
    return [
      `Current model request ${request}/${this.policy.requests}. Including this request, at most ${remaining} tool-capable responses remain; request ${this.policy.requests} is only for the final answer.`,
      `Remaining tool calls: ${remainingTools}/${this.policy.tools}; remaining tool batches: ${remainingRounds}/${this.policy.toolRounds}. Never request more calls than remain. ${remaining === 0 ? "No further tools are available; give the final answer from observed evidence now." : "Leave enough capacity to cover every requested question and verification."}`,
      this.checked ? `Last actual verification exit code: ${this.lastVerification}; ${this.currentVerification === 0 ? "no later tool has invalidated that check." : "there is no current successful verification."}` : "",
      ...(summary ? ["Report actual checks, incomplete work and outstanding risks. Do not issue any more tools."] :
        verifyOnly ? [`This is the last tool-capable request. Only the configured verification command is available now. Run exactly ${JSON.stringify(this.testCommand)} if needed. No edits or other commands.`] : [
      this.profiled && this.write && this.testCommand && this.policy.requests <= 8 && remaining > 2 && !regional ?
        !this.checked ? "Run the exact configured baseline test first. Use its failures to scope your inspection." :
        "Use failure locations and the index. Limit exploration to one batch of up to four short reads. Use Select-String with narrow context for large files. Avoid duplicate reads and irrelevant files. Once the failing lines are known, patch directly, test and reserve time to repair and retest." :
      this.profiled ? "Use the file index. Read small, relevant files once (up to 4096 tokens per tool), locate symbols in large files, batch related reads. Do not repeat unchanged ranges." :
      "Use the provided file index. For large files, locate the named functions and their line numbers first, then read only necessary ranges, normally at most 60 lines. Never dump full large files or repeat ranges already read: command output is capped at 1024 tokens and truncation wastes context and budget. Read only the files needed to answer the user's questions. The command tool accepts only cmd; execution parameters are host-owned.",
      regional && this.write ? "Use one small apply_patch per visual region. Prefer a few CSS declarations over rewriting entire components. Reserve separate turns for checks." :
      this.write ? "Combine related source and test changes in a single apply_patch call where possible. Budget the remaining calls for verification and any necessary repair; avoid optional reads after a successful final verification." : "Cover each part of the user's question before drilling deeper into one file. You may group independent, short read commands for different parts in the same response; the host executes them serially, never concurrently. Answer from the files actually read. Snapshot-external imports remain unavailable; state that limit instead of searching outside.",
      this.write && this.testCommand ? `Configured verification command (exact cmd): ${JSON.stringify(this.testCommand)}. ${this.checked
        ? this.profiled && this.currentVerification === 0
          ? "The current content passed. Do not repeat the check without a change. Compare the requested behavior with the evidence and report any gaps."
          : "Run it separately after any change. Diagnose actual failures, fix and retest."
        : "No matching verification has run yet. Run it before editing and again after the final modification, as a separate command."}` : "No whole-task test result is implied by a model answer.",
      remaining === 1 && this.write && this.testCommand ? "One tool response remains. Prefer the configured verification after changes. Report any unverified changes honestly." :
      remaining === 2 && this.write && this.testCommand && this.checked && this.currentVerification !== 0 ?
        "Only two tool responses remain. If a repair is needed, patch now using the observed failure and already read lines. The next response is needed for the exact configured test. Do not re-read for extra context. If there is not enough evidence to patch safely, report that explicitly." :
      remaining <= 3 && this.write && this.testCommand ? "Stop expanding the change now. Finish the necessary patch and leave room for the exact verification command before the final answer." : "",
    ]),
    ].filter(Boolean).join("\n");
  }
}
