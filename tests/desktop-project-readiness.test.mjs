import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";

test("Electron explicitly checks installed versions and the fixed Node binary without a key or project scripts", { timeout: 150_000 }, async () => {
  const run = createRunDirectory("desktop project readiness 中文"), project = path.join(run.root, "readiness project"), data = path.join(run.root, "desktop"), temp = path.join(run.root, "temp");
  const ledger = path.join(run.root, "test-budget.jsonl"), commands = { pretest: "node marker.cjs", test: "node marker.cjs" };
  const dependencies = { "ready-package": "1.0.0", "missing-package": "1.0.0", "wrong-version": "^2.0.0" }, optionalDependencies = { "optional-package": "1.0.0" };
  const manifest = JSON.stringify({ name: "readiness-fixture", private: true, version: "1.0.0", scripts: commands, dependencies, optionalDependencies });
  const lock = JSON.stringify({ name: "readiness-fixture", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "readiness-fixture", version: "1.0.0", dependencies, optionalDependencies },
    "node_modules/ready-package": { version: "1.0.0" }, "node_modules/missing-package": { version: "1.0.0" },
    "node_modules/wrong-version": { version: "2.1.0" }, "node_modules/optional-package": { version: "1.0.0", optional: true } } });
  mkdirSync(project); mkdirSync(temp);
  writeFileSync(path.join(project, "package.json"), manifest); writeFileSync(path.join(project, "package-lock.json"), lock);
  writeFileSync(path.join(project, "marker.cjs"), "require('node:fs').writeFileSync('UNEXPECTED_MARKER.txt', 'must not run');");
  for (const [name, version] of [["ready-package", "1.0.0"], ["wrong-version", "2.0.0"]]) {
    const directory = path.join(project, "node_modules", name); mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name, version, main: "run.cjs", scripts: { install: "node run.cjs" } }));
    writeFileSync(path.join(directory, "run.cjs"), "require('node:fs').writeFileSync('UNEXPECTED_MARKER.txt', 'must not run');");
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(key.toUpperCase())));
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: temp, TMP: temp });
  let app, passed = false;
  try {
    app = await _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env });
    const page = await waitForFreshDesktop(app), before = readFileSync(ledger);
    await app.evaluate(() => { globalThis.readinessNetworkCalls = 0; globalThis.fetch = async () => { globalThis.readinessNetworkCalls++; throw new Error("SYNTHETIC_READINESS_NETWORK_FORBIDDEN"); }; });
    await app.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }); }, project);
    await page.getByRole("button", { name: "选择项目", exact: true }).click();
    await page.getByRole("heading", { name: "一起构建 readiness project", exact: true }).waitFor();
    const current = await page.evaluate(() => window.lcodex.request({ type: "snapshot" })), projectId = current.state.projects[0].id;
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "检查项目", exact: true }).click();
    await page.getByRole("button", { name: "刷新项目体检", exact: true }).waitFor();
    await page.getByRole("button", { name: "核对依赖和 Node", exact: true }).click();
    await page.getByText(/实际版本 24\.8\.0/).waitFor();
    const report = await page.evaluate(projectId => window.lcodex.request({ type: "check-project-readiness", projectId }), projectId);
    assert.equal(report.ok, true, report.code);
    assert.deepEqual(report.projectReadiness.node, { status: "ready", version: "24.8.0" });
    assert.equal(report.projectReadiness.dependencies.status, "checked");
    assert.deepEqual(Object.fromEntries(report.projectReadiness.dependencies.entries.map(({ name, state }) => [name, state])), {
      "missing-package": "missing", "optional-package": "not-installed-optional", "ready-package": "matches-lock", "wrong-version": "version-mismatch",
    });
    assert.equal(report.state.runtime.key, false); assert.equal(report.state.busy, false);
    assert.ok(report.state.chats.every(chat => chat.execution === "idle" && chat.messages.length === 0 && chat.tools.length === 0));
    assert.equal(JSON.stringify(report.projectReadiness).includes("node marker.cjs"), false);
    assert.equal(await app.evaluate(() => globalThis.readinessNetworkCalls), 0);
    assert.deepEqual(readFileSync(ledger), before);
    assert.equal(readFileSync(path.join(project, "package.json"), "utf8"), manifest);
    assert.equal(readFileSync(path.join(project, "package-lock.json"), "utf8"), lock);
    assert.equal(existsSync(path.join(project, "UNEXPECTED_MARKER.txt")), false);
    assert.equal(existsSync(path.join(data, "UNEXPECTED_MARKER.txt")), false);
    assert.equal(existsSync(path.join(data, "tasks")), false);
    await app.close(); app = undefined; passed = true;
  } finally {
    await stopAndCloseDesktop(app);
    if (passed) run.cleanup(); else console.log("Retained desktop readiness fixture:", path.basename(run.root));
  }
});
