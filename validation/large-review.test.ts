import assert from "node:assert/strict";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { REVIEW_CHANGE_LIMIT } from "../src/shared/project-limits.js";
import { snapshot } from "./fixtures.js";
import { prepareReviewWorkspace, restoreReviewWorkspace } from "./review-workspace.js";
import { createRunDirectory } from "./run-directory.js";
import { validationShell } from "./test-runtime.js";
import { WindowsFileGuard } from "./windows-file-guard.js";

test("the unchanged review file limit is enforced before publishing any frozen proposal", {
  skip: process.platform !== "win32" || !existsSync(validationShell), timeout: 120_000,
}, async () => {
  const run = createRunDirectory("large review change limit"), project = path.join(run.root, "project"), state = path.join(run.root, "state");
  mkdirSync(project); mkdirSync(state);
  writeFileSync(path.join(project, "package.json"), '{"name":"fixture","private":true}\n');
  const baseline = snapshot(project), guard = new WindowsFileGuard(validationShell, run.root);
  let live: { close(): void } | undefined, clean = false;
  try {
    const task = await prepareReviewWorkspace(project, state, guard);
    live = task;
    for (let index = 0; index <= REVIEW_CHANGE_LIMIT; index++) {
      writeFileSync(path.join(task.workspace, `candidate-${index.toString().padStart(4, "0")}.mjs`), "export {};\n");
    }
    const privateDir = path.join(task.taskDirectory, "private");
    await assert.rejects(task.seal(), { message: "REVIEW_CHANGE_LIMIT" });
    assert.equal(existsSync(path.join(privateDir, "review.json")), false);
    assert.equal(existsSync(path.join(privateDir, "frozen.json")), false);
    assert.deepEqual(snapshot(project), baseline);

    unlinkSync(path.join(task.workspace, `candidate-${REVIEW_CHANGE_LIMIT}.mjs`));
    const review = await task.seal();
    assert.equal(review.changes.length, REVIEW_CHANGE_LIMIT);
    assert.ok(review.changes.every(change => change.kind === "add"));
    task.suspend(); live = undefined;
    const reopened = restoreReviewWorkspace(project, state, task.taskDirectory, review.id, guard);
    live = reopened;
    assert.deepEqual(reopened.review, review);
    assert.deepEqual(snapshot(project), baseline);
    clean = true;
  } finally {
    live?.close();
    if (clean) run.cleanup();
  }
});
