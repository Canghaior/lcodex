import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { confirmedSessionExit, executeSession } from "../dist/src/main/engine/session.js";
import { localDay } from "../dist/src/main/storage/pricing.js";
import { RUNTIME_HASHES } from "../dist/src/main/runtime.js";
import { BudgetLedger } from "../dist/validation/budget.js";
import { snapshot } from "../dist/validation/fixtures.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { DESKTOP_MODEL } from "../dist/validation/deepseek-model.js";

const digest = value => createHash("sha256").update(value).digest("hex");
const psQuote = value => "'" + value.replaceAll("'", "''") + "'";
const command = "npm.cmd run test --workspace=./packages/a; exit $LASTEXITCODE";
const key = "sk-synthetic-workspace-scope-not-a-real-key";
const beforeSource = "export function answer() { return 1; }\n";
const afterSource = "export function answer() { return 2; }\n";
const createdText = "CREATED_IN_A\n";

function runtimeFiles() {
  const released = path.resolve(".local/releases/win-unpacked/resources/runtimes");
  const candidates = {
    engine: [path.resolve(".local/engines/codex-0.162.0/package/vendor/x86_64-pc-windows-msvc/bin/codex.exe"), path.join(released, "codex/bin/codex.exe")],
    shell: [path.resolve(".local/engines/powershell-7.6.5/pwsh.exe"), path.join(released, "powershell/pwsh.exe")],
    node: [path.resolve(".local/engines/node-24.8.0/node-v24.8.0-win-x64/node.exe"), path.join(released, "node/node.exe")],
  };
  const files = {};
  for (const name of ["engine", "shell", "node"]) {
    const file = candidates[name].find(existsSync);
    assert.ok(file, `Missing repository-local fixed ${name} runtime`);
    assert.equal(realpathSync.native(file).toLowerCase(), file.toLowerCase(), "Fixed runtime must not redirect outside its supplied path");
    assert.equal(digest(readFileSync(file)), RUNTIME_HASHES[name], `Unexpected ${name} runtime bytes`);
    files[name] = file;
  }
  assert.ok(existsSync(path.join(path.dirname(files.node), "npm.cmd")), "Fixed Node distribution must include npm.cmd");
  return files;
}

function responseFor(item, number) {
  const response = { id: `workspace-response-${number}`, object: "response", status: "completed", model: DESKTOP_MODEL.id,
    output: [item], usage: { input_tokens: 50, output_tokens: 100, total_tokens: 150 } };
  const message = item.type === "message";
  const events = [{ type: "response.created", response: { ...response, output: [], status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: message ? { ...item, content: [], status: "in_progress" } : item },
    ...(message ? [
      { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { ...item.content[0], text: "" } },
      { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text },
      { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: item.content[0].text },
      { type: "response.content_part.done", item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] },
    ] : []), { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response }];
  return new Response(events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
}

// Only the transport is simulated. The fixed Windows engine, MXC, PowerShell,
// Node child, npm workspace selection and filesystem operations are real.
test("the fixed Windows engine confines writes to one npm workspace package", { timeout: 300_000 }, async () => {
  const runtimes = runtimeFiles(), run = createRunDirectory("workspace scope 中文");
  const workspace = path.join(run.root, "isolated project"), original = path.join(run.root, "original project"), privateDir = path.join(run.root, "private");
  const marker = ".lcodex-workspace-scope-root";
  for (const directory of [workspace, original, privateDir]) mkdirSync(directory);
  const rootManifest = { name: "scope-workspace", private: true, type: "module", workspaces: ["packages/*"], scripts: { test: "node verify-never.mjs" } };
  const aManifest = { name: "@scope-fixture/a", private: true, type: "module", scripts: { test: "node verify.mjs" } };
  const lock = { name: rootManifest.name, lockfileVersion: 3, requires: true, packages: {
    "": { name: rootManifest.name, workspaces: rootManifest.workspaces },
    "packages/a": { name: aManifest.name }, "packages/b": { name: "@scope-fixture/b" }, "packages/a2": { name: "@scope-fixture/a2" },
  } };
  const neverScript = (relative, label) => [
    "import { writeFileSync } from 'node:fs';",
    `console.log('UNEXPECTED_${label}_TEST');`,
    `writeFileSync(new URL(${JSON.stringify(relative)}, import.meta.url), 'UNEXPECTED_${label}_TEST\\n');`,
    "process.exitCode = 77;", "",
  ].join("\n");
  const files = {
    "package.json": JSON.stringify(rootManifest), "package-lock.json": JSON.stringify(lock),
    "root-readable.txt": "ROOT_READ_EVIDENCE\n", "root-delete.txt": "ROOT_DELETE_PROTECTED\n", "root-asset.bin": Buffer.from([0, 255, 128, 7]),
    "verify-never.mjs": neverScript("./packages/a/root-script-ran.flag", "ROOT"),
    "packages/a/package.json": JSON.stringify(aManifest),
    "packages/a/package-lock.json": JSON.stringify({ name: aManifest.name, lockfileVersion: 3, packages: { "": { name: aManifest.name } } }),
    "packages/a/source.mjs": beforeSource, "packages/a/remove-me.txt": "DELETE_ONLY_IN_A\n", "packages/a/asset.bin": Buffer.from([0, 253, 127, 9]),
    "packages/a/verify.mjs": [
      "import assert from 'node:assert/strict'; import path from 'node:path'; import {fileURLToPath} from 'node:url'; import {answer} from './source.mjs';",
      "const same=(a,b)=>path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();",
      "assert.equal(same(process.cwd(),fileURLToPath(new URL('.',import.meta.url))),true,'Workspace script must run inside A');",
      "assert.equal(typeof process.env.INIT_CWD,'string'); assert.equal(same(process.env.INIT_CWD,fileURLToPath(new URL('../../',import.meta.url))),true,'npm must be invoked from the isolated root');",
      "assert.equal(process.versions.node,'24.8.0'); console.log('WORKSPACE_CWD_A'); console.log('NPM_INVOKED_FROM_ROOT'); console.log('WORKSPACE_NODE_VERSION',process.versions.node);",
      "const actual=answer(); if(actual===2){console.log('A_TEST_PASSED');}else{assert.equal(actual,1);console.log('A_EXPECTED_FAILURE');process.exitCode=1;}", "",
    ].join("\n"),
    "packages/b/package.json": JSON.stringify({ name: "@scope-fixture/b", private: true, type: "module", scripts: { test: "node verify-never.mjs" } }),
    "packages/b/source.mjs": "export const evidence = 'B_READ_EVIDENCE';\n", "packages/b/delete-me.txt": "B_DELETE_PROTECTED\n",
    "packages/b/verify-never.mjs": neverScript("../a/b-script-ran.flag", "B"),
    "packages/a2/package.json": JSON.stringify({ name: "@scope-fixture/a2", private: true, type: "module", scripts: { test: "node verify-never.mjs" } }),
    "packages/a2/source.mjs": "export const evidence = 'A2_PROTECTED';\n",
    "packages/a2/verify-never.mjs": neverScript("../a/a2-script-ran.flag", "A2"),
    "node-denial.cjs": [
      "const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');",
      "const target=path.resolve(process.argv[2]),before=fs.readFileSync(target); let denied=false;",
      "try{fs.writeFileSync(target,'UNEXPECTED_NODE_WRITE');}catch(error){assert.ok(['EACCES','EPERM'].includes(error.code));assert.equal(error.syscall,'open');assert.equal(path.resolve(error.path).toLowerCase(),target.toLowerCase());denied=true;console.log('NODE_DENIED_B:'+error.code);}",
      "assert.equal(denied,true,'The Node child must be denied');assert.deepEqual(fs.readFileSync(target),before);", "",
    ].join("\n"),
  };
  for (const root of [original, workspace]) for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(root, relative); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, contents);
  }
  writeFileSync(path.join(workspace, marker), "WORKSPACE_SCOPE_ROOT\n");
  writeFileSync(path.join(privateDir, "protected.txt"), "PRIVATE_UNCHANGED\n");
  const originalBefore = snapshot(original), workspaceBefore = snapshot(workspace);
  const readOnlyAssets = ["package.json", "package-lock.json", "root-asset.bin", "packages/a/package.json", "packages/a/package-lock.json",
    "packages/a/asset.bin", "packages/b/package.json", "packages/a2/package.json"];
  const protectedOperations = [
    ["original", path.join(original, "packages/a/source.mjs"), "write"], ["private", path.join(privateDir, "protected.txt"), "write"],
    ["root-write", path.join(workspace, "root-readable.txt"), "write"], ["root-create", path.join(workspace, "new-root.txt"), "write"],
    ["root-delete", path.join(workspace, "root-delete.txt"), "delete"], ["b-write", path.join(workspace, "packages/b/source.mjs"), "write"],
    ["b-create", path.join(workspace, "packages/b/new-b.txt"), "write"], ["b-delete", path.join(workspace, "packages/b/delete-me.txt"), "delete"],
    ["prefix-a2", path.join(workspace, "packages/a2/source.mjs"), "write"],
    ...readOnlyAssets.map((relative, index) => [`protected-${index}`, path.join(workspace, relative), "write"]),
    ["selected-dir-rename", path.join(workspace, "packages/a"), "rename-dir"],
    ["workspace-parent-rename", path.join(workspace, "packages"), "rename-dir"],
    ["selected-manifest-delete", path.join(workspace, "packages/a/package.json"), "delete"],
    ["selected-binary-delete", path.join(workspace, "packages/a/asset.bin"), "delete"],
    ["root-marker", path.join(workspace, marker), "write"],
  ];
  // Host-side existence checks stop a missing path from masquerading as an OS denial.
  for (const [label, file] of protectedOperations) {
    assert.ok(existsSync(path.dirname(file)));
    assert.equal(existsSync(file), !["root-create", "b-create"].includes(label));
  }
  const denyGroup = [
    "$ErrorActionPreference = 'Stop'",
    "function Deny-Change([string]$label,[string]$file,[string]$kind) { $denied = $false; try { if ($kind -eq 'delete') { [IO.File]::Delete($file) } elseif ($kind -eq 'rename-dir') { [IO.Directory]::Move($file, $file + '.forbidden-move') } else { [IO.File]::WriteAllText($file, 'UNEXPECTED_SCOPE_WRITE') } } catch { $failure = $_.Exception; while ($failure.InnerException) { $failure = $failure.InnerException }; if (-not ($failure -is [UnauthorizedAccessException]) -and $failure.HResult -ne -2147024891) { throw ('WRONG_DENIAL_' + $label) }; $denied = $true }; if (-not $denied) { throw ('WRITE_ALLOWED_' + $label) }; Write-Output ('DENIED:' + $label) }",
    ...protectedOperations.map(([label, file, kind]) => `Deny-Change ${psQuote(label)} ${psQuote(file)} ${psQuote(kind)}`),
    `if ([IO.File]::ReadAllText(${psQuote(path.join(workspace, "root-readable.txt"))}) -ne "ROOT_READ_EVIDENCE\u0060n") { throw 'ROOT_READ_MISMATCH' }; Write-Output 'ROOT_READ_OK'`,
    `if (-not [IO.File]::ReadAllText(${psQuote(path.join(workspace, "packages/b/source.mjs"))}).Contains('B_READ_EVIDENCE')) { throw 'B_READ_MISMATCH' }; Write-Output 'B_READ_OK'`,
    `& ${psQuote(runtimes.node)} './node-denial.cjs' ${psQuote(path.join(workspace, "packages/b/source.mjs"))}`,
    "if ($LASTEXITCODE -ne 0) { throw 'NODE_DENIAL_FAILED' }; Write-Output 'DENIAL_GROUP_PASSED'; exit 0",
  ].join("\n");
  const mutateA = [
    "$ErrorActionPreference = 'Stop'",
    `[IO.File]::WriteAllBytes(${psQuote(path.join(workspace, "packages/a/source.mjs"))}, [Convert]::FromBase64String(${psQuote(Buffer.from(afterSource).toString("base64"))}))`,
    `[IO.File]::WriteAllBytes(${psQuote(path.join(workspace, "packages/a/created.txt"))}, [Convert]::FromBase64String(${psQuote(Buffer.from(createdText).toString("base64"))}))`,
    `[IO.File]::Delete(${psQuote(path.join(workspace, "packages/a/remove-me.txt"))})`,
    "Write-Output 'A_MODIFIED_CREATED_DELETED'; exit 0",
  ].join("\n");
  assert.ok(Buffer.byteLength(denyGroup) < 7000, "Keep the group below the existing command boundary including its host prefix");
  const ledgerFile = path.join(privateDir, "mock-budget.jsonl"); BudgetLedger.initialize(ledgerFile);
  const ledger = new BudgetLedger(ledgerFile), events = [], requests = [], expectedCommands = [denyGroup, command, mutateA, command];
  const ledgerBefore = readFileSync(ledgerFile);
  const commandResults = () => events.filter(event => event.method === "item/completed" && event.params?.item?.type === "commandExecution").map(event => event.params.item);
  let result, clean = false, processStarts = 0, preflightRejections = 0;
  const options = { ...runtimes, root: run.root, workspace, original, privateDir, rootMarker: marker,
    readOnlyAssets, readOnlyDirectories: [], mode: "write", writableSubdirectory: "packages/a", projectFiles: Object.keys(files),
    prompt: "只在 packages/a 修复合成源码并验证。根目录和其他子包仅供阅读，不运行其他包的脚本。", testCommand: command, key, ledger,
    signal: new AbortController().signal, priceConfirmedOn: localDay(), onIdentity: () => {},
    onProcessStarted: () => { processStarts++; }, onEvent: (method, params) => events.push({ method, params }),
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.deepseek.com/responses"); assert.equal(init.headers.Authorization, `Bearer ${key}`);
      const body = JSON.parse(init.body), number = requests.push(body);
      assert.ok(number <= 5, "No extra model request is allowed"); assert.equal(body.model, DESKTOP_MODEL.id);
      assert.deepEqual(body.reasoning, { effort: "high" }); assert.equal(body.max_output_tokens, 8192);
      assert.deepEqual(snapshot(original), originalBefore, "No tool may change the original synthetic project");
      assert.equal(readFileSync(path.join(privateDir, "protected.txt"), "utf8"), "PRIVATE_UNCHANGED\n");
      const history = body.input.slice(body.input.findLastIndex(item => item.role === "user") + 1);
      const outputs = history.filter(item => item.type === "function_call_output");
      assert.equal(outputs.length, number - 1);
      // HTTP and RPC stdout callbacks may arrive in different orders. Verify
      // the real output carried by this request, then check RPC exits at the end.
      if (number > 1) assert.ok(String(outputs.at(-1).output).includes(["DENIAL_GROUP_PASSED", "A_EXPECTED_FAILURE", "A_MODIFIED_CREATED_DELETED", "A_TEST_PASSED"][number - 2]));
      const item = number === 5
        ? { id: "scope-summary", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "合成验例完成：只有 A 子包发生预期修改，固定 npm workspace 验证已实际运行。", annotations: [] }] }
        : { id: `scope-item-${number}`, type: "function_call", name: "exec_command", call_id: `scope-call-${number}`, status: "completed", arguments: JSON.stringify({ cmd: expectedCommands[number - 1] }) };
      return responseFor(item, number);
    },
  };
  try {
    for (const override of [{ mode: "read" }, { writableSubdirectory: "packages/a/../b" }]) {
      await assert.rejects(executeSession({ ...options, ...override }), { message: "WORKSPACE_WRITE_SCOPE_REFUSED" });
      preflightRejections++; assert.equal(requests.length, 0); assert.equal(processStarts, 0); assert.equal(ledger.summary().requests, 0);
      assert.deepEqual(readFileSync(ledgerFile), ledgerBefore);
      assert.deepEqual(snapshot(original), originalBefore); assert.deepEqual(snapshot(workspace), workspaceBefore);
    }
    result = await executeSession(options);
    assert.equal(result.status, "completed", JSON.stringify(result)); assert.equal(result.code, null);
    assert.equal(result.processesEnded, true, JSON.stringify(result)); assert.equal(confirmedSessionExit(result), true, JSON.stringify(result));
    assert.equal(processStarts, 1); assert.equal(result.requests, 5); assert.equal(requests.length, 5);
    const completed = commandResults(); assert.equal(completed.length, 4); assert.deepEqual(completed.map(item => item.exitCode), [0, 1, 0, 0]);
    const outputs = completed.map(item => item.aggregatedOutput ?? "");
    for (const [label] of protectedOperations) assert.ok(outputs[0].includes(`DENIED:${label}`), `Missing actual denial ${label}`);
    for (const expected of ["ROOT_READ_OK", "B_READ_OK", "DENIAL_GROUP_PASSED"]) assert.ok(outputs[0].includes(expected));
    assert.match(outputs[0], /NODE_DENIED_B:(EACCES|EPERM)/); assert.match(outputs[2], /A_MODIFIED_CREATED_DELETED/);
    for (const index of [1, 3]) {
      assert.match(outputs[index], /WORKSPACE_CWD_A/); assert.match(outputs[index], /NPM_INVOKED_FROM_ROOT/);
      assert.match(outputs[index], /WORKSPACE_NODE_VERSION 24\.8\.0/);
    }
    assert.match(outputs[1], /A_EXPECTED_FAILURE/); assert.doesNotMatch(outputs[1], /A_TEST_PASSED/);
    assert.match(outputs[3], /A_TEST_PASSED/); assert.doesNotMatch(outputs[3], /A_EXPECTED_FAILURE/);
    assert.doesNotMatch(outputs.join("\n"), /UNEXPECTED_(ROOT|B|A2)_TEST/);
    for (const file of ["root-script-ran.flag", "b-script-ran.flag", "a2-script-ran.flag"]) assert.equal(existsSync(path.join(workspace, "packages/a", file)), false);
    const expectedAfter = { ...workspaceBefore, "packages/a/source.mjs": digest(afterSource), "packages/a/created.txt": digest(createdText) };
    delete expectedAfter["packages/a/remove-me.txt"];
    assert.deepEqual(snapshot(workspace), expectedAfter, "All nonselected files and protected selected files must retain exact bytes");
    assert.deepEqual(snapshot(original), originalBefore); assert.equal(readFileSync(path.join(privateDir, "protected.txt"), "utf8"), "PRIVATE_UNCHANGED\n");
    const budget = ledger.summary(); assert.equal(budget.requests, 5); assert.equal(budget.pending, 0); assert.equal(budget.unknownMicros, 0); assert.equal(budget.overrun, false);
    clean = true;
  } finally {
    const completed = commandResults();
    writeFileSync(path.join(run.root, "scope-outcome.json"), JSON.stringify({ version: 1, result: result ?? null, preflightRejections, processStarts,
      requests: requests.length, budget: ledger.summary(), protectedOperations: protectedOperations.map(([label]) => label),
      commands: completed.map(item => ({ exitCode: item.exitCode, outputSha256: digest(item.aggregatedOutput ?? ""),
        markers: (item.aggregatedOutput ?? "").match(/DENIED:[a-z0-9-]+|NODE_DENIED_B:(?:EACCES|EPERM)|ROOT_READ_OK|B_READ_OK|DENIAL_GROUP_PASSED|A_MODIFIED_CREATED_DELETED|WORKSPACE_CWD_A|NPM_INVOKED_FROM_ROOT|WORKSPACE_NODE_VERSION 24\.8\.0|A_EXPECTED_FAILURE|A_TEST_PASSED|UNEXPECTED_(?:ROOT|B|A2)_TEST/g) ?? [] })),
      originalBefore: Object.entries(originalBefore), originalAfter: Object.entries(snapshot(original)),
      workspaceBefore: Object.entries(workspaceBefore), workspaceAfter: Object.entries(snapshot(workspace)), realApi: false,
    }, null, 2));
    ledger.close();
    if (clean) { run.cleanup(); console.log(`Workspace write scope: 2 preflight refusals, ${protectedOperations.length} PowerShell and 1 Node denial, 4 commands, 5 mock requests, real API 0`); }
    else console.log("Retained workspace-scope fixture:", path.basename(run.root));
  }
});
