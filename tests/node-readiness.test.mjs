import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { probeNodeReadiness, runtimePaths } from "../dist/src/main/runtime.js";

test("Node readiness executes the fixed binary version check without project code or inherited Node options", { timeout: 20_000 }, async () => {
  const run = createRunDirectory("fixed Node readiness"), original = process.env.NODE_OPTIONS;
  try {
    const runtime = runtimePaths(path.resolve("."), "", false, process.env.USERPROFILE);
    const marker = path.join(run.root, "unexpected-script-marker.txt"), script = path.join(run.root, "project preload.cjs");
    writeFileSync(script, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "unexpected");`);
    process.env.NODE_OPTIONS = "--require " + '"' + script.replaceAll("\\", "/") + '"';
    const version = await probeNodeReadiness(runtime.node, run.root);
    assert.deepEqual(version, { status: "ready", version: "24.8.0" });
    assert.equal(existsSync(marker), false);
    assert.deepEqual(await probeNodeReadiness(undefined, run.root), { status: "unavailable" });
    assert.deepEqual(await probeNodeReadiness("node", run.root), { status: "failed" });
    assert.deepEqual(await probeNodeReadiness(script, run.root), { status: "failed" });
    assert.equal(existsSync(marker), false);
  } finally {
    if (original === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = original;
    run.cleanup();
  }
});
