import { validationShell } from "./test-runtime.js";
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { desktopCommandContract, desktopCommandHistory, guardedPowerShellCommand } from "./desktop-command-contract.js";
import { createRunDirectory } from "./run-directory.js";
import { ResponsesStream } from "./responses-stream.js";
import { assertFinalAnswer, SessionProgress } from "./session-progress.js";

const options = { workspace: path.resolve(".local/test-project"), shell: "pinned-shell", rootMarker: ".lcodex-root", readOnlyAssets: [], readOnly: false };
function sample(args: Record<string, unknown> = { cmd: "Get-Content 'source.txt'" }) {
  const item = { id: "item1", type: "function_call", call_id: "call1", name: "exec_command", status: "completed", arguments: JSON.stringify(args) };
  const response = { id: "r1", status: "completed", output: [item] };
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: item.arguments.slice(0, 7) },
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: item.arguments.slice(7) },
    { type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ];
  const wire = () => events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join("");
  return { response, events, wire };
}

test("cmd-only model calls execute with host-owned parameters and retain exact identities and command text", async () => {
  const contract = desktopCommandContract(options), data = sample();
  const { batch } = contract.response(data.wire(), data.response), chunks: string[] = [];
  const ids: string[] = [];
  await batch.deliver({ write: bytes => { chunks.push(bytes); }, beforeTool: call => { ids.push(call.callId); }, afterTool: async () => {}, signal: new AbortController().signal });
  const parser = new ResponsesStream(); parser.push(chunks.join(""));
  const item = (parser.finish().response.output as { id: string; call_id: string; arguments: string }[])[0]!;
  assert.equal(item.id, "item1"); assert.equal(item.call_id, "call1"); assert.deepEqual(ids, ["call1"]);
  assert.deepEqual(JSON.parse(item.arguments), { cmd: guardedPowerShellCommand("Get-Content 'source.txt'", options.workspace), shell: options.shell, login: false,
    workdir: options.workspace, yield_time_ms: 30000, max_output_tokens: 1024 });
  assert.deepEqual(desktopCommandHistory([item, { type: "function_call_output", call_id: "call1", output: "actual" }]),
    [data.response.output[0], { type: "function_call_output", call_id: "call1", output: "actual" }].map((v, i) => i === 0 ? { ...item, arguments: data.response.output[0]!.arguments } : v));
});

test("invalid arguments and inconsistent deltas are rejected before any adaptation", () => {
  const contract = desktopCommandContract(options);
  for (const args of [{ cmd: "x", shell: "attacker" }, { cmd: "x", max_output_tokens: 10000 }, { cmd: "x", workdir: "../outside" }, { cmd: "x", sandbox_permissions: "require_escalated" }, { cmd: "a\0b" }, { cmd: 1 }, { cmd: "" }, { cmd: "中".repeat(2800) }]) {
    const data = sample(args); assert.throws(() => contract.response(data.wire(), data.response), /REFUSED/);
  }
  const data = sample(); data.events[1]!.delta = "different";
  assert.throws(() => contract.response(data.wire(), data.response), /REFUSED/);
});

test("history unwraps the recorded workspace across restarts and retains legacy commands", () => {
  const command = "Get-ChildItem -Force | Select-Object Mode,Length,Name";
  const input = [
    { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: guardedPowerShellCommand(command, "C:\\old profile\\workspace"), workdir: "C:\\old profile\\workspace" }) },
    { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: command, workdir: "D:\\new workspace" }) },
  ];
  assert.deepEqual(desktopCommandHistory(input).map(item => JSON.parse(item.arguments)), [{ cmd: command }, { cmd: command }]);
});

test("actual PowerShell refuses an unexpected starting directory before any side effect", () => {
  const run = createRunDirectory("command cwd 中文");
  const expected = path.join(run.root, "expected ' project"), wrong = path.join(run.root, "wrong");
  const shell = validationShell;
  mkdirSync(expected); mkdirSync(wrong);
  try {
    const command = guardedPowerShellCommand("Set-Content -LiteralPath './sentinel.txt' -Value 'EXECUTED' -NoNewline", expected);
    const bad = spawnSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], { cwd: wrong, windowsHide: true, timeout: 10000, encoding: "utf8" });
    assert.equal(bad.error, undefined); assert.equal(bad.status, 1); assert.match(bad.stderr, /LCODEX_PROJECT_CWD_MISMATCH/);
    assert.equal(existsSync(path.join(wrong, "sentinel.txt")), false);
    assert.equal(existsSync(path.join(expected, "sentinel.txt")), false);
    const good = spawnSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], { cwd: expected, windowsHide: true, timeout: 10000, encoding: "utf8" });
    assert.equal(good.error, undefined); assert.equal(good.status, 0, good.stderr);
    assert.equal(readFileSync(path.join(expected, "sentinel.txt"), "utf8"), "EXECUTED");
  } finally { run.cleanup(); }
});

test("reserved verification exposes only the exact configured command and rejects alternatives", () => {
  const contract = desktopCommandContract({ ...options, verifyCommand: "npm.cmd test; exit $LASTEXITCODE" });
  const tools = contract.tools([{ type: "function", name: "exec_command" }, { type: "custom", name: "apply_patch" }]);
  assert.equal(tools.length, 1);
  const data = sample({ cmd: "npm.cmd test; exit $LASTEXITCODE" }); contract.response(data.wire(), data.response);
  const other = sample({ cmd: "npm.cmd test; Set-Content x forged" });
  assert.throws(() => contract.response(other.wire(), other.response), /TASK_VERIFICATION_REQUIRED/);
});

test("verification planning uses observed completions, invalidates after tools and never upgrades claims", () => {
  const progress = new SessionProgress("test", true);
  assert.equal(progress.verificationOnly(6), false); assert.equal(progress.verificationOnly(7), true);
  progress.plan("a", "test"); progress.started(); progress.completed({ id: "a", type: "commandExecution", exitCode: 1 });
  assert.equal(progress.verificationOnly(7), true);
  assert.match(progress.instruction(6), /Last actual verification exit code: 1/);
  progress.plan("b", "test"); progress.started(); progress.completed({ id: "b", type: "commandExecution", exitCode: 0 });
  assert.equal(progress.verificationOnly(7), false);
  // Even a completion without an observed start cannot retain an older pass.
  progress.completed({ id: "c", type: "fileChange", exitCode: null });
  assert.equal(progress.verificationOnly(7), true);
  assert.equal(progress.verificationOnly(8), false);
  assert.equal(progress.verificationOnly(4, 1, 5), true);
  assert.equal(progress.verificationOnly(4, 3, 1), true);
  assert.equal(progress.verificationOnly(4, 0, 5), false);
  assert.match(progress.instruction(4, 0, 5), /No further tools are available/);
  assert.equal(new SessionProgress("test", false).verificationOnly(7), false);
  assert.equal(new SessionProgress("", true).verificationOnly(7), false);
});

test("a final DSML tool block is not treated as an answer or executed", () => {
  assert.throws(() => assertFinalAnswer([{ type: "message", content: [{ type: "output_text", text: "<｜｜DSML｜｜tool_calls>\nunsafe" }] }]), /TASK_FINAL_ANSWER_INVALID/);
  assertFinalAnswer([{ type: "message", content: [{ type: "output_text", text: "Tests have not run. The task remains unverified." }] }]);
});

function addFileBatch(input: string, delta = input, changes = {}) {
  const item = { type: "custom_tool_call", name: "apply_patch", id: "a", call_id: "c", status: "completed", input };
  const response = { id: "r", status: "completed", output: [item] };
  const part = { item_id: item.id, output_index: 0 };
  const events = [
    {type:"response.output_item.added",output_index:0,item:{...item,input:""}},
    {type:"response.custom_tool_call_input.delta",...part,delta:delta.slice(0,13)},
    {type:"response.custom_tool_call_input.delta",...part,delta:delta.slice(13)},
    {type:"response.custom_tool_call_input.done",...part,input},
    {type:"response.output_item.done",output_index:0,item},
    {type:"response.completed",response}
  ];
  const wire=events.map((event,sequence_number)=>"data: "+JSON.stringify({...event,sequence_number})+"\n\n").join("");
  return desktopCommandContract({...options,extendedOutput:true,...changes}).response(wire,response);
}

test("Flash normalizes bare Add File blanks only and keeps all validated stream views consistent",async()=>{
  for(const newline of ["\n","\r\n"]) {
    const lines=["*** Begin Patch","*** Add File: nested/b.py","+x=1","","","+y=2","+","*** Update File: a.py","@@"," a","","-b","+c","*** End Patch",""];
    const {response,batch}=addFileBatch(lines.join(newline));
    lines[3]=lines[4]="+";
    const expected=lines.join(newline);
    assert.equal(response.output[0]!.input,expected);
    const events:Record<string,unknown>[]=[];
    const parser=new ResponsesStream(e=>events.push(e));
    await batch.deliver({signal:new AbortController().signal,write:bytes=>parser.push(bytes),beforeTool:call=>{assert.equal(call.callId,"c");},afterTool:async()=>{}});
    assert.deepEqual(parser.finish().response,response);
    assert.equal(events.filter(e=>String(e.type).endsWith(".delta")).map(e=>e.delta).join(""),expected);
    assert.equal(events.find(e=>e.type==="response.custom_tool_call_input.done")!.input,expected);
  }
});

test("Flash never repairs unprefixed code, inconsistent streams or unauthorized patches",()=>{
  const input="*** Begin Patch\n*** Add File: demo.py\n+x=1\n\n+y=2\n*** End Patch";
  assert.throws(()=>addFileBatch(input.replace("+y=2","y=2")),/PROJECT_PATCH_FORMAT_REFUSED/);
  assert.throws(()=>addFileBatch(input,input+"forged"));
  assert.throws(()=>addFileBatch(input.replace("demo.py","../demo.py")),/PROJECT_PATCH_PATH_REFUSED/);
  assert.throws(()=>addFileBatch(input,input,{readOnly:true}),/TASK_READ_ONLY/);
  const full=input.replace("x=1","a".repeat(32768-input.length+3));
  assert.throws(()=>addFileBatch(full),/PROJECT_PATCH_FORMAT_REFUSED/);
});
