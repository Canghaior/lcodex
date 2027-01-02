import { validationShell } from "./test-runtime.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, readdirSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createFixture, snapshot } from "./fixtures.js";
import { recoverUnsealedReview, prepareReviewWorkspace, restoreReviewWorkspace } from "./review-workspace.js";
import { contentHash, WindowsFileGuard } from "./windows-file-guard.js";
import { inspectApplyJournal } from "./apply-journal.js";
import { isolatedEnvironment } from "./isolated-env.js";
import { abandonStoppedIsolatedWorkspace } from "./abandon-isolated.js";

const shell = validationShell;
const options = { skip: process.platform !== "win32" || !existsSync(shell), timeout: 90_000 };

test("orderly suspended review reopens frozen bytes, preserves partial outcomes and refuses replay", options, async () => {
  const fixture = createFixture(false), state = path.join(fixture.root, "state"); mkdirSync(state);
  const guard = new WindowsFileGuard(shell, fixture.root), task = await prepareReviewWorkspace(fixture.project, state, guard);
  writeFileSync(path.join(task.workspace, "invoice.mjs"), "// frozen proposal\n");
  writeFileSync(path.join(task.workspace, "added.txt"), "only once\n");
  writeFileSync(path.join(task.workspace, "user-notes.txt"), "proposed notes\n");
  const review = await task.seal();
  assert.equal((await task.apply(review.id, ["added.txt"]))[0]?.status, "applied");
  task.suspend();
  writeFileSync(path.join(task.workspace, "invoice.mjs"), "// changed after suspension\n");
  writeFileSync(path.join(fixture.project, "user-notes.txt"), "new user edit\n");
  const restored = restoreReviewWorkspace(fixture.project, state, task.taskDirectory, review.id, guard);
  try {
    assert.deepEqual(restored.outcomes, [{ relative: "added.txt", status: "applied" }]);
    await assert.rejects(restored.apply(review.id, ["added.txt"]), /REVIEW_SELECTION_INVALID/);
    const results = await restored.apply(review.id, ["invoice.mjs", "user-notes.txt"]);
    assert.deepEqual(results.map(result => result.status), ["applied", "conflict"]);
    assert.equal(readFileSync(fixture.sourceFile, "utf8"), "// frozen proposal\n");
    assert.equal(readFileSync(path.join(fixture.project, "user-notes.txt"), "utf8"), "new user edit\n");
    assert.equal(restored.journal().split('"type":"intent"').length - 1, 3);
  } finally { restored.close(); fixture.cleanup(); }
});

test("reopening rejects changed evidence, unfinished writes and unsafe handoffs", options, async () => {
  const fixture = createFixture(false), state = path.join(fixture.root, "state"); mkdirSync(state);
  const guard = new WindowsFileGuard(shell, fixture.root), task = await prepareReviewWorkspace(fixture.project, state, guard);
  writeFileSync(path.join(task.workspace, "invoice.mjs"), "// frozen\n");
  const review = await task.seal(); task.suspend();
  const file = path.join(task.taskDirectory, "private/frozen.json"), previous = readFileSync(file);
  try {
    writeFileSync(file, Buffer.concat([previous, Buffer.from(" ")]));
    assert.throws(() => restoreReviewWorkspace(fixture.project, state, task.taskDirectory, review.id, guard), /REVIEW_CONTENT_CHANGED/);
    writeFileSync(file, previous);
    const restored = restoreReviewWorkspace(fixture.project, state, task.taskDirectory, review.id, guard);
    const result = await restored.apply(review.id, ["invoice.mjs"], () => { throw new Error("synthetic interruption"); });
    assert.equal(result[0]?.status, "needs-reconcile");
    assert.throws(() => restored.suspend(), /REVIEW_RECONCILE_REQUIRED/);
    assert.throws(() => restored.close(), /REVIEW_RECONCILE_REQUIRED/);
    assert.throws(() => restoreReviewWorkspace(fixture.project, state, task.taskDirectory, review.id, guard));
    await assert.rejects(prepareReviewWorkspace(fixture.project, state, guard), /PROJECT_LOCK_BUSY_RECONCILE/);
  } finally { fixture.cleanup(); }
});

test("installed dependencies are copied independently, excluded from proposals and checked for mutation", options, async () => {
  const fixture = createFixture(false), state = path.join(fixture.root, "state"); mkdirSync(state);
  const folder = path.join(fixture.project, "node_modules/example"); mkdirSync(folder, { recursive: true });
  const bytes = Buffer.alloc(2 * 1024 * 1024, 65); writeFileSync(path.join(folder, "large-runtime.js"), bytes);
  const guard = new WindowsFileGuard(shell, fixture.root);
  const task = await prepareReviewWorkspace(fixture.project, state, guard);
  try {
    assert.deepEqual(task.readOnlyDirectories, ["node_modules"]);
    const copy = path.join(task.workspace, "node_modules/example/large-runtime.js");
    assert.equal(contentHash(readFileSync(copy)), contentHash(bytes));
    writeFileSync(path.join(task.workspace, "invoice.mjs"), "// changed source\n");
    const review = await task.seal(); assert.equal(review.changes.length, 1);
    assert.deepEqual(review.readOnlyDirectories, ["node_modules"]);
    assert.equal((await task.apply(review.id, ["invoice.mjs"]))[0]?.status, "applied");
    assert.equal(contentHash(readFileSync(path.join(folder, "large-runtime.js"))), contentHash(bytes));
  } finally { task.close(); }
  const changed = await prepareReviewWorkspace(fixture.project, state, guard);
  try {
    writeFileSync(path.join(changed.workspace, "node_modules/example/large-runtime.js"), "mutated");
    await assert.rejects(changed.seal(), /REVIEW_DEPENDENCY_CHANGED/);
    assert.equal(contentHash(readFileSync(path.join(folder, "large-runtime.js"))), contentHash(bytes));
  } finally { changed.close(); fixture.cleanup(); }
});

test("source and dependency capacity limits refuse before creating an applicable review", options, async () => {
  const fixture = createFixture(false), state = path.join(fixture.root, "state"); mkdirSync(state);
  const guard = new WindowsFileGuard(shell, fixture.root), file = path.join(fixture.project, "oversized.txt");
  try {
    writeFileSync(file, Buffer.alloc(1024 * 1024 + 1, 65));
    await assert.rejects(prepareReviewWorkspace(fixture.project, state, guard), /GUARD_TEXT_LIMIT/); unlinkSync(file);
    const deps = path.join(fixture.project, "node_modules/example"); mkdirSync(deps, { recursive: true });
    writeFileSync(path.join(deps, "oversized.bin"), Buffer.alloc(16 * 1024 * 1024 + 1));
    await assert.rejects(prepareReviewWorkspace(fixture.project, state, guard), /GUARD_TEXT_LIMIT/); unlinkSync(path.join(deps, "oversized.bin"));
    writeFileSync(path.join(deps, ".env"), "SYNTHETIC_DEPENDENCY_SECRET");
    await assert.rejects(prepareReviewWorkspace(fixture.project, state, guard), /REVIEW_DEPENDENCY_SENSITIVE_CONTENT/);
  } finally { fixture.cleanup(); }
});

for (const git of [false, true]) test(`isolated review: original preserved, frozen review applied, conflicts retained (git=${git})`, options, async () => {
  const fixture = createFixture(git), state = path.join(fixture.root, "state"); mkdirSync(state);
  mkdirSync(path.join(fixture.project, ".codex")); writeFileSync(path.join(fixture.project, ".codex/config.toml"), "# synthetic local engine configuration\n");
  const guard = new WindowsFileGuard(shell, fixture.root);
  const original = snapshot(fixture.project);
  const task = await prepareReviewWorkspace(fixture.project, state, guard);
  try {
    assert.equal(existsSync(path.join(task.workspace, ".env")), false);
    assert.equal(existsSync(path.join(task.workspace, ".git")), false);
    assert.equal(existsSync(path.join(task.workspace, ".codex")), false);
    writeFileSync(path.join(task.workspace, "invoice.mjs"), "// reviewed version\n");
    unlinkSync(path.join(task.workspace, "README.md"));
    writeFileSync(path.join(task.workspace, "new file 中文.txt"), "new file\n");
    writeFileSync(path.join(task.workspace, "user-notes.txt"), "agent notes\n");
    assert.deepEqual(snapshot(fixture.project), original);
    const review = await task.seal();
    assert.equal(review.changes.length, 4);
    assert.equal(review.verificationLocation, "isolated-copy");
    assert.ok(review.excluded.includes(".env"));
    // Caller mutations cannot alter the private selection or frozen contents.
    review.changes[0]!.before = null;
    writeFileSync(path.join(task.workspace, "invoice.mjs"), "// changed AFTER review\n");
    writeFileSync(path.join(fixture.project, "user-notes.txt"), "user concurrent notes\n");
    await assert.rejects(task.apply("wrong-review", ["invoice.mjs"]), /SELECTION_INVALID/);
    const outcomes = await task.apply(review.id, ["invoice.mjs", "README.md", "new file 中文.txt", "user-notes.txt"]);
    assert.deepEqual(outcomes.map(item => item.status), ["applied", "applied", "applied", "conflict"]);
    assert.equal(readFileSync(fixture.sourceFile, "utf8"), "// reviewed version\n");
    assert.equal(existsSync(path.join(fixture.project, "README.md")), false);
    assert.equal(readFileSync(path.join(fixture.project, "new file 中文.txt"), "utf8"), "new file\n");
    assert.equal(readFileSync(path.join(fixture.project, "user-notes.txt"), "utf8"), "user concurrent notes\n");
    assert.equal(snapshot(fixture.project)[".env"], original[".env"]);
    if (git) assert.equal(contentHash(readFileSync(path.join(fixture.project, ".git/index"))), fixture.gitState?.indexSha256);
    await assert.rejects(task.apply(review.id, ["invoice.mjs"]), /SELECTION_INVALID/);
    const journal = task.journal().trim().split("\n").map(line => JSON.parse(line) as { type: string });
    assert.equal(journal.filter(line => line.type === "intent").length, 4);
    assert.equal(journal.filter(line => line.type === "result").length, 4);
  } finally { task.close(); fixture.cleanup(); }
});

test("native apply holds file and ancestor handles across compare and write", options, async () => {
  const fixture = createFixture(false), guard = new WindowsFileGuard(shell, fixture.root);
  const folder = path.join(fixture.project, "folder"), file = path.join(folder, "code.txt"); mkdirSync(folder); writeFileSync(file, "before");
  let callbackRan = false;
  try {
    const result = await guard.apply(fixture.project, "folder/code.txt", contentHash("before"), Buffer.from("after"), () => {
      callbackRan = true;
      assert.throws(() => writeFileSync(file, "other editor"));
      assert.throws(() => renameSync(folder, path.join(fixture.project, "renamed")));
      assert.throws(() => renameSync(fixture.project, path.join(fixture.root, "moved-project")));
    });
    assert.equal(callbackRan, true); assert.equal(result.status, "applied");
    assert.equal(readFileSync(file, "utf8"), "after");
  } finally { fixture.cleanup(); }
});

test("occupied additions, link redirection and hard links never overwrite other files", options, async () => {
  const fixture = createFixture(false), guard = new WindowsFileGuard(shell, fixture.root);
  const outside = path.join(fixture.root, "outside"); mkdirSync(outside);
  const sentinel = path.join(outside, "sentinel.txt"); writeFileSync(sentinel, "keep");
  const junction = path.join(fixture.project, "redirect"), hard = path.join(fixture.project, "hard.txt");
  try {
    const occupied = await guard.apply(fixture.project, "invoice.mjs", null, Buffer.from("overwrite"));
    assert.deepEqual(occupied, { status: "refused", code: "GUARD_EXISTS", mayHaveChanged: false });
    symlinkSync(outside, junction, "junction");
    const redirect = await guard.apply(fixture.project, "redirect/sentinel.txt", contentHash("keep"), Buffer.from("lost"));
    assert.deepEqual(redirect, { status: "refused", code: "GUARD_TYPE_REFUSED", mayHaveChanged: false });
    await assert.rejects(guard.capture(fixture.project), /TYPE_REFUSED/);
    unlinkSync(junction);
    linkSync(sentinel, hard);
    assert.equal((await guard.apply(fixture.project, "hard.txt", contentHash("keep"), Buffer.from("lost"))).code, "GUARD_TYPE_REFUSED");
    await assert.rejects(guard.capture(fixture.project), /TYPE_REFUSED/);
    assert.equal(readFileSync(sentinel, "utf8"), "keep");
  } finally { if (existsSync(junction)) unlinkSync(junction); if (existsSync(hard)) unlinkSync(hard); fixture.cleanup(); }
});

test("unsupported content and excluded candidate files refuse review without original writes", options, async () => {
  const fixture = createFixture(false), state = path.join(fixture.root, "state"); mkdirSync(state);
  const guard = new WindowsFileGuard(shell, fixture.root), baseline = snapshot(fixture.project);
  const task = await prepareReviewWorkspace(fixture.project, state, guard);
  try {
    writeFileSync(path.join(task.workspace, ".env.local"), "synthetic exclusion");
    await assert.rejects(task.seal(), /EXCLUDED_CHANGE/);
    unlinkSync(path.join(task.workspace, ".env.local"));
    writeFileSync(path.join(task.workspace, "binary.bin"), Buffer.from([0, 255]));
    await assert.rejects(task.seal(), /BINARY_CHANGE/);
    assert.deepEqual(snapshot(fixture.project), baseline);
  } finally { task.close(); fixture.cleanup(); }
});

test("bounded binary assets survive the copy unchanged and cannot become writable proposals", options, async () => {
  const fixture = createFixture(false), state = path.join(fixture.root, "state"); mkdirSync(state);
  const asset = path.join(fixture.project, "asset.bin"), bytes = Buffer.from([137, 80, 78, 71, 0, 255]); writeFileSync(asset, bytes);
  const guard = new WindowsFileGuard(shell, fixture.root), task = await prepareReviewWorkspace(fixture.project, state, guard);
  try {
    assert.deepEqual(task.readOnlyAssets, ["asset.bin"]);
    assert.deepEqual(readFileSync(path.join(task.workspace, "asset.bin")), bytes);
    writeFileSync(path.join(task.workspace, "asset.bin"), "changed into text");
    await assert.rejects(task.seal(), /BINARY_CHANGE/);
    unlinkSync(path.join(task.workspace, "asset.bin"));
    await assert.rejects(task.seal(), /BINARY_CHANGE/);
    writeFileSync(path.join(task.workspace, "asset.bin"), bytes);
    writeFileSync(path.join(task.workspace, "README.md"), "Updated project instructions\n");
    const review = await task.seal();
    assert.deepEqual(review.readOnlyAssets, ["asset.bin"]);
    assert.deepEqual(review.changes.map(change => change.relative), ["README.md"]);
    assert.equal((await task.apply(review.id, ["README.md"]))[0]?.status, "applied");
    assert.deepEqual(readFileSync(asset), bytes);
  } finally { task.close(); fixture.cleanup(); }
});

test("empty UTF-8 files are valid and unsafe relative paths are refused", options, async () => {
  const fixture = createFixture(false), guard = new WindowsFileGuard(shell, fixture.root);
  try {
    const before = contentHash(readFileSync(fixture.sourceFile));
    assert.equal((await guard.apply(fixture.project, "invoice.mjs", before, Buffer.alloc(0))).status, "applied");
    assert.equal(readFileSync(fixture.sourceFile).length, 0);
    assert.equal((await guard.apply(fixture.project, "empty new.txt", null, Buffer.alloc(0))).status, "applied");
    assert.equal(readFileSync(path.join(fixture.project, "empty new.txt")).length, 0);
    assert.equal((await guard.apply(fixture.project, "new folder/子目录/source.txt", null, Buffer.from("new source"))).status, "applied");
    assert.equal(readFileSync(path.join(fixture.project, "new folder/子目录/source.txt"), "utf8"), "new source");
    for (const relative of ["../outside.txt", "invoice.mjs:stream", ".git/config", "CON.txt"]) {
      const outcome = await guard.apply(fixture.project, relative, null, Buffer.from("refuse"));
      assert.equal(outcome.status, "refused"); assert.match(outcome.code!, /PATH_REFUSED|EXCLUDED/);
    }
  } finally { fixture.cleanup(); }
});

test("interrupted addition leaves durable evidence, blocks replay and retains the project lock after restart", options, async () => {
  const fixture = createFixture(false), state = path.join(fixture.root, "state"); mkdirSync(state);
  const script = `
    import {prepareReviewWorkspace} from './dist/validation/review-workspace.js';
    import {WindowsFileGuard} from './dist/validation/windows-file-guard.js';
    import {writeFileSync} from 'node:fs';
    import path from 'node:path';
    const task=await prepareReviewWorkspace(${JSON.stringify(fixture.project)},${JSON.stringify(state)},new WindowsFileGuard(${JSON.stringify(shell)},${JSON.stringify(fixture.root)}));
    writeFileSync(path.join(task.workspace,'interrupted.txt'),'complete candidate');
    const review=await task.seal();
    const result=await task.apply(review.id,['interrupted.txt'],()=>{throw new Error('synthetic cancellation after CREATE_NEW');});
    if(result[0]?.status!=='needs-reconcile') process.exit(2);
    let closeRefused=false; try {task.close();}catch{closeRefused=true;}
    if(!closeRefused) process.exit(3);
    console.log(JSON.stringify({taskDirectory:task.taskDirectory}));
    process.exit(0);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), env: isolatedEnvironment(fixture.root, process.env), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout.setEncoding("utf8"); child.stdout.on("data", chunk => { output += String(chunk); }); child.stderr.resume();
  const timer = setTimeout(() => child.kill(), 30_000);
  try {
    const code = await new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
    assert.equal(code, 0);
    const result = JSON.parse(output.trim()) as { taskDirectory: string };
    assert.equal(readFileSync(path.join(fixture.project, "interrupted.txt")).length, 0);
    const journal = readFileSync(path.join(result.taskDirectory, "private/apply.jsonl"), "utf8");
    const guard = new WindowsFileGuard(shell, fixture.root);
    const tree = await guard.capture(fixture.project);
    const pending = inspectApplyJournal(journal, new Map(tree.files.map(file => [file.relative, file.sha256])));
    assert.equal(pending.length, 1); assert.equal(pending[0]?.observation, "diverged");
    assert.equal(pending[0]?.action, "needs-reconcile");
    await assert.rejects(abandonStoppedIsolatedWorkspace(fixture.project, state, result.taskDirectory, guard), /TASK_ORIGINAL_WRITE_REQUIRES_RECONCILIATION/);
    assert.ok(readFileSync(path.join(result.taskDirectory, "private/frozen.json"), "utf8").includes(Buffer.from("complete candidate").toString("base64")));
    await assert.rejects(prepareReviewWorkspace(fixture.project, state, guard), /PROJECT_LOCK_BUSY_RECONCILE/);
    assert.equal(readFileSync(path.join(fixture.project, "interrupted.txt")).length, 0);
  } finally { clearTimeout(timer); fixture.cleanup(); }
});

test("a mid-write process and coordinator exit preserves partial bytes and durable reconciliation evidence", options, async () => {
  const fixture = createFixture(false), state = path.join(fixture.root, "state"); mkdirSync(state);
  const file = path.join(fixture.project, "interrupted.txt"), before = "a".repeat(256 * 1024), after = "b".repeat(256 * 1024);
  writeFileSync(file, before);
  const child = spawn(process.execPath, [path.resolve("dist/validation/apply-interruption-worker.js"), fixture.project, state, fixture.root, shell],
    { cwd: process.cwd(), env: isolatedEnvironment(fixture.root, process.env), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout.setEncoding("utf8"); child.stdout.on("data", chunk => { output += String(chunk); }); child.stderr.resume();
  const timer = setTimeout(() => child.kill(), 30_000);
  try {
    const code = await new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
    assert.equal(code, 17);
    const result = JSON.parse(output.trim()) as { taskDirectory: string };
    const actual = readFileSync(file, "utf8");
    assert.equal(actual, after.slice(0, after.length / 2) + before.slice(before.length / 2));
    const journal = readFileSync(path.join(result.taskDirectory, "private/apply.jsonl"), "utf8");
    assert.ok(!journal.includes('"type":"result"'));
    const guard = new WindowsFileGuard(shell, fixture.root), captured = await guard.capture(fixture.project);
    const pending = inspectApplyJournal(journal, new Map(captured.files.map(entry => [entry.relative, entry.sha256])));
    assert.deepEqual(pending.map(item => [item.relative, item.observation, item.action]), [["interrupted.txt", "diverged", "needs-reconcile"]]);
    const baseline = JSON.parse(readFileSync(path.join(result.taskDirectory, "private/baseline.json"), "utf8")) as { files: { relative: string; base64: string }[] };
    const frozen = JSON.parse(readFileSync(path.join(result.taskDirectory, "private/frozen.json"), "utf8")) as typeof baseline;
    assert.equal(Buffer.from(baseline.files.find(entry => entry.relative === "interrupted.txt")!.base64, "base64").toString(), before);
    assert.equal(Buffer.from(frozen.files.find(entry => entry.relative === "interrupted.txt")!.base64, "base64").toString(), after);
    await assert.rejects(prepareReviewWorkspace(fixture.project, state, guard), /PROJECT_LOCK_BUSY_RECONCILE/);
    assert.equal(readFileSync(file, "utf8"), actual);
  } finally { clearTimeout(timer); fixture.cleanup(); }
});

test("recover a large finished workspace only for its dead owner and unchanged project, then apply once", options, async () => {
  const fixture = createFixture(false), original = path.join(fixture.root,"state"), state = path.join(fixture.root,"copy");
  mkdirSync(original);
  const guard = new WindowsFileGuard(shell,fixture.root);
  const task = await prepareReviewWorkspace(fixture.project,original,guard);
  const dir = path.join(state,path.basename(task.taskDirectory));
  const files = Array.from({length:10},(_,i)=> "module" + i + ".py");
  const source = "# 模拟长任务回归\n".repeat(1100);
  try {
    for (const name of files) writeFileSync(path.join(task.workspace,name), source);
    const cache = path.join(task.workspace,"__pycache__");
    mkdirSync(cache);
    writeFileSync(path.join(cache,"module0.cpython-312.pyc"),Buffer.from("cb0d0d0a"+"00".repeat(32),"hex"));
    mkdirSync(state);
    for (const item of readdirSync(original,{recursive:true,withFileTypes:true})) {
      const src = path.join(item.parentPath,item.name);
      const dst = path.join(state,path.relative(original,src));
      if (item.isDirectory()) mkdirSync(dst,{recursive:true});
      else copyFileSync(src,dst);
    }
  } finally { task.close(); }
  const recover = () => recoverUnsealedReview(fixture.project,state,dir,guard);
  const lock = path.join(state,readdirSync(state).find(n=>n.endsWith(".lock"))!);
  const owner = JSON.parse(readFileSync(lock,"utf8"));
  try {
    await assert.rejects(recover(), /OWNER_ACTIVE/);
    const child = spawnSync(process.execPath, ["-e","process.exit(0)"],{windowsHide:true});
    assert.equal(child.status,0);
    writeFileSync(lock,JSON.stringify({...owner,pid:child.pid}));
    const extra = path.join(fixture.project,"user-edit.txt");
    writeFileSync(extra,"mine");
    await assert.rejects(recover(),/REVIEW_PROJECT_CHANGED/);
    unlinkSync(extra);
    const binary = path.join(dir,"workspace","__pycache__","unknown.cpython-312.pyc");
    writeFileSync(binary,Buffer.from("cb0d0d0a"+"00".repeat(32),"hex"));
    await assert.rejects(recover(),/REVIEW_BINARY_CHANGE/);
    unlinkSync(binary);
    assert.ok(existsSync(lock));
    const id = await recover();
    assert.ok(!existsSync(lock));
    assert.ok(!existsSync(path.join(fixture.project,files[0]!)));
    const review = restoreReviewWorkspace(fixture.project,state,dir,id,guard,await guard.rootIdentity(fixture.project));
    try {
      assert.deepEqual(review.review.changes.map(c=>c.relative),files);
      const results = await review.apply(id,files);
      assert.equal(results.filter(r=>r.status==="applied").length,files.length);
      for (const file of files) assert.equal(readFileSync(path.join(fixture.project,file),"utf8"),source);
      assert.ok(!existsSync(path.join(fixture.project,"__pycache__")));
      await assert.rejects(review.apply(id,files),/REVIEW_SELECTION_INVALID/);
    } finally { review.close(); }
    assert.ok(!existsSync(lock));
  } finally { fixture.cleanup(); }
});
