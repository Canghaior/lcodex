import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { desktopCommandContract, desktopCommandHistory, guardedPowerShellCommand } from "./desktop-command-contract.js";
import { isolatedEnvironment } from "./isolated-env.js";
import { ResponsesStream } from "./responses-stream.js";
import { createRunDirectory } from "./run-directory.js";
import { validationShell } from "./test-runtime.js";

const base = { workspace: path.resolve(".local/configured verification"), shell: "pinned-shell", rootMarker: ".lcodex-root-test", readOnlyAssets: [], readOnly: false };
const configured = "npm.cmd test; exit $LASTEXITCODE";
const engineTools = [{ type: "function", name: "exec_command" }, { type: "custom", name: "apply_patch" }];
type Arguments = { cmd: string; shell: string; login: boolean; workdir: string; yield_time_ms: number; max_output_tokens: number };
function sample(command: string) {
  const item = { id: "item-verify", type: "function_call", call_id: "call-verify", name: "exec_command", status: "completed", arguments: JSON.stringify({ cmd: command }) };
  const response = { id: "response-verify", status: "completed", output: [item] };
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: item.arguments },
    { type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ];
  return { response, wire: events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join("") };
}
function adapted(command: string, options: Parameters<typeof desktopCommandContract>[0]) {
  const data = sample(command);
  const result = desktopCommandContract(options).response(data.wire, data.response);
  const item = (result.response.output as { arguments: string }[])[0]!;
  return { ...result, args: JSON.parse(item.arguments) as Arguments };
}

test("only an exact frozen verification command receives the v2 strict wrapper and unchanged host execution parameters", async () => {
  const options = { ...base, configuredVerification: configured };
  const exact = adapted(configured, options);
  assert.match(exact.args.cmd, /^# lcodex:cwd-check:v2\n\$ErrorActionPreference = 'Stop'\n/);
  assert.equal(exact.args.cmd.endsWith("# lcodex:command\n" + configured), true);
  assert.deepEqual({ ...exact.args, cmd: "original" }, { cmd: "original", shell: base.shell, login: false, workdir: base.workspace, yield_time_ms: 30000, max_output_tokens: 1024 });
  for (const command of [configured + " ", configured.toUpperCase(), configured + "; Write-Output 'later'", "Get-ChildItem"]) {
    const actual = adapted(command, options).args;
    assert.equal(actual.cmd, guardedPowerShellCommand(command, base.workspace));
    assert.match(actual.cmd, /^# lcodex:cwd-check:v1\n/);
  }
  const contract = desktopCommandContract(options);
  assert.deepEqual(contract.tools(engineTools), desktopCommandContract(base).tools(engineTools));
  const chunks: string[] = [];
  await exact.batch.deliver({ write: chunk => { chunks.push(chunk); }, beforeTool: () => {}, afterTool: async () => {}, signal: new AbortController().signal });
  const parser = new ResponsesStream(); parser.push(chunks.join(""));
  const delivered = (parser.finish().response.output as { arguments: string; id: string; call_id: string }[])[0]!;
  assert.equal(delivered.id, "item-verify"); assert.equal(delivered.call_id, "call-verify");
  assert.deepEqual(JSON.parse(delivered.arguments), exact.args);
});

test("configured verification and the reserved final tool round retain separate restrictions and the native size ceiling", () => {
  const options = { ...base, configuredVerification: configured, verifyCommand: configured };
  const contract = desktopCommandContract(options), tools = contract.tools(engineTools);
  assert.equal(tools.length, 1);
  assert.deepEqual((tools[0]!.parameters as { properties: { cmd: { enum: string[] } } }).properties.cmd.enum, [configured]);
  assert.match(adapted(configured, options).args.cmd, /^# lcodex:cwd-check:v2\n/);
  const other = sample(configured + " ");
  assert.throws(() => contract.response(other.wire, other.response), { message: "TASK_VERIFICATION_REQUIRED" });
  // Older callers that set only the reserved-round restriction still produce v1.
  assert.equal(adapted(configured, { ...base, verifyCommand: configured }).args.cmd, guardedPowerShellCommand(configured, base.workspace));
  const oversized = "x".repeat(8192);
  assert.throws(() => adapted(oversized, { ...base, configuredVerification: oversized }), { message: "PROJECT_COMMAND_SIZE_REFUSED" });
});

test("recorded v1 and v2 commands unwrap to the exact original text across workspaces without rewriting results or unmatched prefixes", () => {
  const oldWorkspace = "C:\\old user's workspace", newWorkspace = "D:\\new workspace";
  const command = "Write-Output '$ErrorActionPreference'; exit $LASTEXITCODE";
  // Literal v1 evidence is independent of the current wrapper implementation.
  const v1 = "# lcodex:cwd-check:v1\nif (-not [string]::Equals((Get-Location).ProviderPath, 'C:\\old user''s workspace', [StringComparison]::OrdinalIgnoreCase)) { throw 'LCODEX_PROJECT_CWD_MISMATCH' }\n# lcodex:command\n" + command;
  const v2 = guardedPowerShellCommand(command, oldWorkspace, command);
  const call = (id: string, cmd: string, workdir?: string) => ({ id, type: "function_call", name: "exec_command", call_id: `${id}-call`, status: "completed", arguments: JSON.stringify({ cmd, ...(workdir === undefined ? {} : { workdir }) }) });
  const result = { type: "function_call_output", call_id: "v2-call", output: "original failure output", status: "completed" };
  const reasoning = { type: "reasoning", id: "reasoning", summary: [], encrypted_content: "synthetic-retained" };
  const input = [call("v1", v1, oldWorkspace), call("v2", v2, oldWorkspace), call("raw", command, newWorkspace), call("wrong-root", v2, newWorkspace), call("no-root", v2), result, reasoning];
  const before = JSON.stringify(input), output = desktopCommandHistory(input);
  assert.equal(JSON.stringify(input), before);
  const commands = output.slice(0, 5).map(item => JSON.parse(item.arguments).cmd);
  assert.deepEqual(commands, [command, command, command, v2, v2]);
  for (let index = 0; index < 5; index++) {
    const original = input[index]! as ReturnType<typeof call>;
    assert.deepEqual(output[index], { ...original, arguments: JSON.stringify({ cmd: commands[index] }) });
  }
  assert.deepEqual(output[5], result); assert.deepEqual(output[6], reasoning);
});

const nativeOptions = { skip: process.platform !== "win32" || !existsSync(validationShell), timeout: 60_000 };
function nativeFixture() {
  const run = createRunDirectory("configured verification 中文");
  const workspace = path.join(run.root, "user's project"), wrong = path.join(run.root, "wrong");
  for (const directory of [workspace, wrong, path.join(run.root, "temp"), path.join(run.root, "profile")]) mkdirSync(directory);
  const env = isolatedEnvironment(run.root, process.env);
  const invoke = (command: string, cwd = workspace) => spawnSync(validationShell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
    { cwd, env, windowsHide: true, timeout: 10_000, maxBuffer: 32 * 1024, encoding: "utf8" });
  return { ...run, workspace, wrong, invoke, options: { ...base, workspace, shell: validationShell } };
}

test("pinned PowerShell reports a missing configured command as failure before exit LASTEXITCODE can mask it", nativeOptions, () => {
  const f = nativeFixture(); let passed = false;
  try {
    const missing = `lcodex-synthetic-missing-${randomUUID().replaceAll("-", "")}`;
    const command = `${missing}; exit $LASTEXITCODE`;
    const legacy = f.invoke(adapted(command, f.options).args.cmd);
    assert.equal(legacy.error, undefined); assert.equal(legacy.signal, null);
    assert.equal(legacy.status, 0); assert.match(legacy.stderr, new RegExp(missing));
    const strict = f.invoke(adapted(command, { ...f.options, configuredVerification: command }).args.cmd);
    assert.equal(strict.error, undefined); assert.equal(strict.signal, null);
    assert.equal(strict.status, 1); assert.match(strict.stderr, new RegExp(missing));
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("pinned PowerShell retains actual native exit 1 and 0 and refuses the wrong directory before a strict command runs", nativeOptions, () => {
  const f = nativeFixture(); let passed = false;
  try {
    const quotedShell = "'" + validationShell.replaceAll("'", "''") + "'";
    for (const code of [1, 0]) {
      const command = `& ${quotedShell} -NoLogo -NoProfile -NonInteractive -Command 'exit ${code}'; exit $LASTEXITCODE`;
      const result = f.invoke(adapted(command, { ...f.options, configuredVerification: command }).args.cmd);
      assert.equal(result.error, undefined); assert.equal(result.signal, null); assert.equal(result.status, code);
    }
    const command = "Set-Content -LiteralPath './should-not-exist.txt' -Value 'synthetic' -NoNewline";
    const wrong = f.invoke(adapted(command, { ...f.options, configuredVerification: command }).args.cmd, f.wrong);
    assert.equal(wrong.error, undefined); assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /LCODEX_PROJECT_CWD_MISMATCH/);
    assert.equal(existsSync(path.join(f.workspace, "should-not-exist.txt")), false);
    assert.equal(existsSync(path.join(f.wrong, "should-not-exist.txt")), false);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});
