import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { desktopCommandContract, desktopCommandHistory, guardedPowerShellCommand } from "./desktop-command-contract.js";
import { projectToolPolicy, validWritableSubdirectory } from "./project-tool-policy.js";
import { ResponsesStream } from "./responses-stream.js";

const workspace = path.resolve(".local/synthetic scoped workspace"), shell = "fixed-pwsh", rootMarker = ".lcodex-root-test";
const scope = "packages/api";
const scoped = (assets: readonly string[] = []) => projectToolPolicy(workspace, shell, rootMarker, assets, scope);
const patch = (operation: "Add File" | "Update File" | "Delete File", file: string) =>
  `*** Begin Patch\n*** ${operation}: ${file}\n${operation === "Add File" ? "+new\n" : operation === "Update File" ? "@@\n-old\n+new\n" : ""}*** End Patch`;
const move = (from: string, to: string) => `*** Begin Patch\n*** Update File: ${from}\n*** Move to: ${to}\n@@\n-old\n+new\n*** End Patch`;
const operations = ["Add File", "Update File", "Delete File"] as const;
const options = { workspace, shell, rootMarker, readOnlyAssets: [], readOnly: false, writableSubdirectory: scope };

test("all patch operations permit only strict descendants of the configured package including absolute paths", () => {
  const policy = scoped();
  for (const operation of operations) {
    for (const file of ["packages/api/source.ts", "packages/api/nested/new.ts", "packages\\api\\source.ts", path.join(workspace, "packages/api/source.ts"),
      ...(process.platform === "win32" ? ["PACKAGES/API/Source.ts"] : [])]) {
      policy.patch(patch(operation, file));
    }
  }
  policy.patch(move("packages/api/a.ts", "packages/api/nested/b.ts"));
  policy.patch(move(path.join(workspace, "packages/api/a.ts"), path.join(workspace, "packages/api/nested/b.ts")));
});

test("root paths and sibling prefixes never borrow a package's write scope", () => {
  const policy = scoped();
  for (const operation of operations) {
    for (const file of ["package.json", "packages", "packages/api", "packages/site/a.ts", "packages/api-other/a.ts", "packages/apis/a.ts", "other/packages/api/a.ts",
      path.join(workspace, "package.json"), path.join(workspace, "packages/api"), path.join(workspace, "packages/site/a.ts")]) {
      assert.throws(() => policy.patch(patch(operation, file)), { message: "PROJECT_WRITE_SCOPE_REFUSED" });
    }
    for (const file of ["../outside.ts", "packages/api/../site/a.ts", path.join(path.dirname(workspace), "outside.ts"), "//server/share/a.ts"]) {
      assert.throws(() => policy.patch(patch(operation, file)), /PROJECT_.*REFUSED/);
    }
  }
});

test("moves validate both source and destination and cannot import, export or rename the selected directory itself", () => {
  const policy = scoped(), inside = "packages/api/source.ts";
  for (const outside of ["package.json", "packages/site/other.ts", "packages/api-other/other.ts", "packages/api", path.join(workspace, "packages/site/other.ts")]) {
    assert.throws(() => policy.patch(move(inside, outside)), { message: "PROJECT_WRITE_SCOPE_REFUSED" });
    assert.throws(() => policy.patch(move(outside, inside)), { message: "PROJECT_WRITE_SCOPE_REFUSED" });
  }
});

test("scope cannot override protected metadata, dependencies or known read-only assets", () => {
  const policy = scoped(["packages/api/assets/logo.png"]);
  for (const file of ["packages/api/.env", "packages/api/.git/config", "packages/api/node_modules/library/index.js", "packages/api/.ssh/id_rsa", `packages/api/${rootMarker}`, "packages/api/private.pem"]) {
    for (const operation of operations) assert.throws(() => policy.patch(patch(operation, file)), { message: "PROJECT_PATCH_PATH_REFUSED" });
    assert.throws(() => policy.patch(move("packages/api/a.ts", file)), { message: "PROJECT_PATCH_PATH_REFUSED" });
  }
  for (const file of ["packages/api/assets/logo.png", path.join(workspace, "packages/api/assets/logo.png"), ...(process.platform === "win32" ? ["packages/api/assets/LOGO.png"] : [])]) {
    for (const operation of operations) assert.throws(() => policy.patch(patch(operation, file)), { message: "PROJECT_ASSET_READ_ONLY" });
    assert.throws(() => policy.patch(move("packages/api/a.ts", file)), { message: "PROJECT_ASSET_READ_ONLY" });
    assert.throws(() => policy.patch(move(file, "packages/api/a.ts")), { message: "PROJECT_ASSET_READ_ONLY" });
  }
});

test("invalid host scope is refused while unscoped behavior and the shell envelope remain unchanged", () => {
  for (const value of [scope, "api", "packages/app one", "包/应用"]) assert.equal(validWritableSubdirectory(value, rootMarker), true);
  for (const value of [null, 1, {}, [], undefined]) assert.equal(validWritableSubdirectory(value, rootMarker), false);
  for (const value of ["", ".", "..", "packages/../api", "packages/api/", "packages//api", "/packages/api", path.join(workspace, "packages/api"), "C:packages", "packages\\api",
    " packages/api", "packages/api ", "packages/api.", "packages/user's api", "packages/*", "packages/{api,site}", "packages/[ab]", "packages/.env", "node_modules", ".git", "NUL", "COM¹", "CONOUT$", "packages/id_dsa", "packages/id_ecdsa.pub", "a".repeat(240), rootMarker]) {
    assert.equal(validWritableSubdirectory(value, rootMarker), false);
    assert.throws(() => projectToolPolicy(workspace, shell, rootMarker, [], value), { message: "PROJECT_WRITE_SCOPE_INVALID" });
  }
  const unrestricted = projectToolPolicy(workspace, shell, rootMarker);
  unrestricted.patch(patch("Update File", "package.json"));
  unrestricted.patch(patch("Add File", "user's file.txt"));
  unrestricted.patch(move("packages/api/a.ts", "packages/site/a.ts"));
  // Pure envelope validation only: this text is never executed by the test.
  // The real MXC probe, not a command-text heuristic, must prevent its effect.
  const args = { cmd: "Set-Content -LiteralPath '../sibling.txt' -Value 'synthetic'", shell, login: false, workdir: workspace, max_output_tokens: 1024, yield_time_ms: 30000 };
  scoped().functionCall("exec_command", args); unrestricted.functionCall("exec_command", args);
  assert.throws(() => scoped().functionCall("exec_command", { ...args, workdir: path.dirname(workspace) }), { message: "PROJECT_CWD_REFUSED" });
});

function sample(items: Record<string, unknown>[]) {
  const response = { id: "scope-response", status: "completed", output: items };
  const events: Record<string, unknown>[] = [];
  items.forEach((item, output_index) => events.push({ type: "response.output_item.added", output_index, item }, { type: "response.output_item.done", output_index, item }));
  events.push({ type: "response.completed", response });
  return { response, wire: events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join("") };
}
const patchItem = (id: string, input: string) => ({ id, type: "custom_tool_call", name: "apply_patch", call_id: `${id}-call`, status: "completed", input });

test("desktop contract applies the same scope to the whole response and still honors read-only and reserved verification", async () => {
  const item = patchItem("inside", patch("Add File", "packages/api/new.ts")), data = sample([item]);
  const contract = desktopCommandContract(options), result = contract.response(data.wire, data.response);
  const chunks: string[] = [];
  await result.batch.deliver({ write: chunk => { chunks.push(chunk); }, beforeTool: () => {}, afterTool: async () => {}, signal: new AbortController().signal });
  const parser = new ResponsesStream(); parser.push(chunks.join(""));
  assert.deepEqual(parser.finish().response.output, [item]);
  const laterOutside = sample([item, patchItem("outside", patch("Delete File", "packages/site/existing.ts"))]);
  assert.throws(() => contract.response(laterOutside.wire, laterOutside.response), { message: "PROJECT_WRITE_SCOPE_REFUSED" });
  assert.throws(() => desktopCommandContract({ ...options, readOnly: true }).response(data.wire, data.response), { message: "TASK_READ_ONLY" });
  assert.throws(() => desktopCommandContract({ ...options, verifyCommand: "npm.cmd test; exit $LASTEXITCODE" }).response(data.wire, data.response), { message: "TASK_VERIFICATION_REQUIRED" });
  const engineTools = [{ type: "function", name: "exec_command" }, { type: "custom", name: "apply_patch" }];
  const { writableSubdirectory: _scope, ...ordinaryOptions } = options;
  assert.deepEqual(contract.tools(engineTools), desktopCommandContract(ordinaryOptions).tools(engineTools));
  const command = "Get-Content './package.json'";
  const history = { id: "command", type: "function_call", call_id: "command-call", name: "exec_command", arguments: JSON.stringify({ cmd: guardedPowerShellCommand(command, workspace), workdir: workspace }) };
  assert.deepEqual(desktopCommandHistory([history, item]), [{ ...history, arguments: JSON.stringify({ cmd: command }) }, item]);
});
