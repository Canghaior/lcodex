import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ProjectUndo } from "../dist/src/main/storage/project-undo.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { isolatedEnvironment } from "../dist/validation/isolated-env.js";

const hash = value => createHash("sha256").update(value).digest("hex");
const rootIdentity = "1".repeat(40);
const options = { skip: process.platform !== "win32" };

function fixture() {
  const run = createRunDirectory("project undo state"), dataRoot = path.join(run.root, "desktop"), projectRoot = path.join(run.root, "project 中文");
  mkdirSync(dataRoot); mkdirSync(projectRoot);
  const project = { id: randomUUID(), name: "synthetic undo", path: projectRoot, files: [], excluded: 0 };
  const calls = [], controls = { refused: new Set(), identity: rootIdentity };
  // These are domain-state simulations only. The separate native suite proves
  // Windows handle/identity/ACL behavior; this mock does not claim that proof.
  const guard = {
    async capture(root) {
      assert.equal(root, projectRoot);
      return { rootIdentity: controls.identity, excluded: [], files: readdirSync(root).sort().map(relative => {
        const bytes = readFileSync(path.join(root, relative));
        return { relative, sha256: hash(bytes), base64: bytes.toString("base64"), kind: "text" };
      }) };
    },
    async apply(root, relative, expected, contents, onLocked, expectedRootIdentity) {
      assert.equal(root, projectRoot); assert.equal(onLocked, undefined);
      assert.equal(expectedRootIdentity, rootIdentity);
      calls.push(relative);
      if (expectedRootIdentity !== controls.identity) return { status: "refused", code: "GUARD_ROOT_CHANGED", mayHaveChanged: false };
      if (controls.refused.delete(relative)) return { status: "refused", code: "GUARD_OPEN_REFUSED", mayHaveChanged: false };
      const file = path.join(root, relative), actual = existsSync(file) ? hash(readFileSync(file)) : null;
      if (actual !== expected) return { status: "conflict" };
      if (contents === null) unlinkSync(file); else writeFileSync(file, contents);
      return { status: "applied" };
    },
  };
  const service = new ProjectUndo(dataRoot, guard);
  const apply = (relative, before, after, taskId, reviewId, status = "applied") => {
    const beforeBytes = before === null ? null : Buffer.from(before), afterBytes = after === null ? null : Buffer.from(after);
    const change = { relative, kind: before === null ? "add" : after === null ? "delete" : "modify",
      before: beforeBytes === null ? null : hash(beforeBytes), after: afterBytes === null ? null : hash(afterBytes) };
    const token = service.beginApplication(project, taskId, reviewId, change, beforeBytes, rootIdentity);
    if (status === "applied") {
      if (afterBytes === null) unlinkSync(path.join(projectRoot, relative)); else writeFileSync(path.join(projectRoot, relative), afterBytes);
    }
    service.finishApplication(project, token, { relative, status });
    return token;
  };
  const stateFile = () => path.join(dataRoot, "project-undo", hash(projectRoot.toLowerCase()), "state.json");
  return { ...run, dataRoot, projectRoot, project, guard, controls, calls, service, apply, stateFile };
}

test("same-task partial applies accumulate, no-write attempts retain the receipt, and a later task replaces it", options, async () => {
  const f = fixture(), task = randomUUID(), review = hash("review one");
  try {
    writeFileSync(path.join(f.projectRoot, "a.txt"), "a0"); writeFileSync(path.join(f.projectRoot, "b.txt"), "b0");
    f.apply("a.txt", "a0", "a1", task, review);
    f.apply("b.txt", "b0", "b1", task, review);
    const first = await f.service.preview(f.project);
    assert.deepEqual(first.files.map(file => [file.relative, file.status]), [["a.txt", "ready"], ["b.txt", "ready"]]);
    const priorReceipt = JSON.parse(readFileSync(f.stateFile(), "utf8")).receipt;
    f.apply("a.txt", "a1", "never applied", randomUUID(), hash("conflicting task"), "conflict");
    assert.deepEqual(JSON.parse(readFileSync(f.stateFile(), "utf8")).receipt, priorReceipt);
    const afterConflict = await f.service.preview(f.project);
    assert.deepEqual(afterConflict.files, first.files);
    assert.equal(readFileSync(path.join(f.projectRoot, "a.txt"), "utf8"), "a1");

    f.apply("a.txt", "a1", "a2", randomUUID(), hash("latest task"));
    const latest = await new ProjectUndo(f.dataRoot, f.guard).preview(f.project);
    assert.deepEqual(latest.files.map(file => file.relative), ["a.txt"]);
    await assert.rejects(f.service.restore(f.project, afterConflict.revision), { message: "PROJECT_UNDO_CHANGED" });
    assert.deepEqual(f.calls, []);
    const restored = await f.service.restore(f.project, latest.revision);
    assert.equal(restored.status, "finished"); assert.equal(restored.files[0].status, "restored");
    assert.equal(readFileSync(path.join(f.projectRoot, "a.txt"), "utf8"), "a1");
    assert.equal(readFileSync(path.join(f.projectRoot, "b.txt"), "utf8"), "b1", "Superseded receipts are not a historical rollback stack");
  } finally { f.cleanup(); }
});

test("partial restoration reports exact results and a fresh explicit preview retries only unrestored files", options, async () => {
  const f = fixture(), task = randomUUID(), review = hash("partial restore");
  try {
    for (const name of ["a", "b"]) { writeFileSync(path.join(f.projectRoot, `${name}.txt`), `${name}0`); f.apply(`${name}.txt`, `${name}0`, `${name}1`, task, review); }
    const preview = await f.service.preview(f.project);
    f.controls.refused.add("b.txt");
    const result = await f.service.restore(f.project, preview.revision);
    assert.equal(result.status, "finished");
    assert.deepEqual(result.files.map(file => file.status), ["restored", "refused"], "The operation does not rewrite its actual refusal as a guessed ready state");
    writeFileSync(path.join(f.projectRoot, "a.txt"), "user edit after restoration");
    const fresh = await new ProjectUndo(f.dataRoot, f.guard).preview(f.project);
    assert.deepEqual(fresh.files.map(file => file.status), ["restored", "ready"]);
    await assert.rejects(f.service.restore(f.project, result.revision), { message: "PROJECT_UNDO_CHANGED" });
    const final = await f.service.restore(f.project, fresh.revision);
    assert.deepEqual(final.files.map(file => file.status), ["restored", "restored"]);
    assert.deepEqual(f.calls, ["a.txt", "b.txt", "b.txt"]);
    assert.equal(readFileSync(path.join(f.projectRoot, "a.txt"), "utf8"), "user edit after restoration");
    assert.equal(readFileSync(path.join(f.projectRoot, "b.txt"), "utf8"), "b0");
  } finally { f.cleanup(); }
});

test("an application pending record disables old undo across restart and never infers completion or replays", options, async () => {
  const f = fixture();
  try {
    writeFileSync(path.join(f.projectRoot, "a.txt"), "before");
    f.apply("a.txt", "before", "after", randomUUID(), hash("first"));
    const available = await f.service.preview(f.project);
    const task = randomUUID(), review = hash("unknown"), change = { relative: "a.txt", kind: "modify", before: hash("after"), after: hash("later") };
    const token = f.service.beginApplication(f.project, task, review, change, Buffer.from("after"), rootIdentity);
    // No native process is launched here. Exercise unknown authority even when
    // observed bytes still happen to match the before state.
    f.service.finishApplication(f.project, token, { relative: "a.txt", status: "needs-reconcile" });
    const preserved = readFileSync(f.stateFile()), reopened = new ProjectUndo(f.dataRoot, f.guard);
    assert.equal((await reopened.preview(f.project)).status, "needs-reconcile");
    await assert.rejects(reopened.restore(f.project, available.revision), { message: "PROJECT_UNDO_RECONCILE_REQUIRED" });
    assert.throws(() => reopened.beginApplication(f.project, task, review, change, Buffer.from("after"), rootIdentity), { message: "PROJECT_UNDO_RECONCILE_REQUIRED" });
    assert.deepEqual(readFileSync(f.stateFile()), preserved);
    assert.deepEqual(f.calls, []);
    assert.equal(readFileSync(path.join(f.projectRoot, "a.txt"), "utf8"), "after");
  } finally { f.cleanup(); }
});

test("an uncertain second restore preserves the first result, keeps the project lock, and never runs the third file or replays", { ...options, timeout: 45_000 }, async () => {
  const f = fixture(), task = randomUUID(), review = hash("uncertain restore");
  let child, timer, passed = false;
  try {
    for (const name of ["a", "b", "c"]) {
      writeFileSync(path.join(f.projectRoot, `${name}.txt`), `${name}0`);
      f.apply(`${name}.txt`, `${name}0`, `${name}1`, task, review);
    }
    const available = await f.service.preview(f.project);
    // The service deliberately retains its real lock descriptor on uncertainty.
    // A narrowly owned Node child lets the test observe that lock while live,
    // then confirm process exit before deleting its own synthetic fixture.
    const worker = `
      import assert from 'node:assert/strict';
      import {createHash} from 'node:crypto';
      import {existsSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
      import path from 'node:path';
      import {ProjectUndo} from './dist/src/main/storage/project-undo.js';
      import {acquireProjectWriteLock} from './dist/validation/project-write-lock.js';
      const input=JSON.parse(process.argv[1]), {project,dataRoot,revision,stateFile}=input;
      const hash=value=>createHash('sha256').update(value).digest('hex'), rootIdentity='1'.repeat(40);
      const projectHash=hash(project.path.toLowerCase()), calls=[];
      let stage='initialize';
      try {
        const guard={
          async capture(root) {
            assert.equal(root,project.path);
            return {rootIdentity,excluded:[],files:readdirSync(root).sort().map(relative=>{
              const bytes=readFileSync(path.join(root,relative));
              return {relative,sha256:hash(bytes),base64:bytes.toString('base64'),kind:'text'};
            })};
          },
          async apply(root,relative,expected,contents,onLocked,expectedRootIdentity) {
            assert.equal(root,project.path); assert.equal(onLocked,undefined); assert.equal(expectedRootIdentity,rootIdentity);
            calls.push(relative);
            assert.equal(hash(readFileSync(path.join(root,relative))),expected);
            assert.ok(Buffer.isBuffer(contents));
            if(relative==='b.txt') {
              writeFileSync(path.join(root,relative),'SYNTHETIC_UNCERTAIN_PARTIAL_WRITE');
              throw new Error('SYNTHETIC_RESULT_LOST_AFTER_WRITE');
            }
            assert.equal(relative,'a.txt','The third file must never be reached');
            writeFileSync(path.join(root,relative),contents);
            return {status:'applied'};
          }
        };
        stage='restore';
        const service=new ProjectUndo(dataRoot,guard), result=await service.restore(project,revision);
        assert.equal(result.status,'needs-reconcile');
        assert.deepEqual(calls,['a.txt','b.txt']);
        assert.equal(result.files.find(file=>file.relative==='a.txt').status,'restored');
        stage='durable-record';
        const bytes=readFileSync(stateFile), record=JSON.parse(bytes);
        assert.deepEqual(record.pending,{type:'restore',relative:'b.txt'});
        assert.deepEqual(record.receipt.files.map(file=>file.status),['restored','ready','ready']);
        const lockFile=path.join(dataRoot,'reviews',projectHash+'.lock'), lockBytes=readFileSync(lockFile);
        assert.equal(JSON.parse(lockBytes).pid,process.pid);
        assert.equal(JSON.parse(lockBytes).projectId,projectHash);
        assert.throws(()=>acquireProjectWriteLock(path.join(dataRoot,'reviews'),project.path),{message:'PROJECT_LOCK_BUSY_RECONCILE_REQUIRED'});
        stage='new-instance';
        const reopened=new ProjectUndo(dataRoot,guard), preview=await reopened.preview(project);
        assert.equal(preview.status,'needs-reconcile');
        assert.equal(preview.files.find(file=>file.relative==='a.txt').status,'restored');
        stage='no-replay';
        await assert.rejects(service.restore(project,revision),{message:'PROJECT_UNDO_RECONCILE_REQUIRED'});
        await assert.rejects(reopened.restore(project,preview.revision),{message:'PROJECT_UNDO_RECONCILE_REQUIRED'});
        assert.deepEqual(calls,['a.txt','b.txt']);
        assert.deepEqual(readFileSync(stateFile),bytes); assert.deepEqual(readFileSync(lockFile),lockBytes);
        assert.equal(readFileSync(path.join(project.path,'a.txt'),'utf8'),'a0');
        assert.equal(readFileSync(path.join(project.path,'b.txt'),'utf8'),'SYNTHETIC_UNCERTAIN_PARTIAL_WRITE');
        assert.equal(readFileSync(path.join(project.path,'c.txt'),'utf8'),'c1');
        process.stdout.write(JSON.stringify({status:'needs-reconcile',calls:2,first:'restored',pending:'b.txt',third:'untouched'}));
      } catch {
        process.stdout.write(JSON.stringify({status:'failed',stage})); process.exitCode=1;
      }
    `;
    child = spawn(process.execPath, ["--input-type=module", "--eval", worker, JSON.stringify({ project: f.project, dataRoot: f.dataRoot, revision: available.revision, stateFile: f.stateFile() })],
      { cwd: process.cwd(), env: isolatedEnvironment(f.root, process.env), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.setEncoding("utf8"); child.stdout.on("data", chunk => { output += chunk; if (Buffer.byteLength(output) > 2048) child.kill(); });
    child.stderr.resume();
    timer = setTimeout(() => child.kill(), 25_000);
    const code = await new Promise((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
    clearTimeout(timer);
    assert.equal(code, 0, output);
    assert.deepEqual(JSON.parse(output), { status: "needs-reconcile", calls: 2, first: "restored", pending: "b.txt", third: "untouched" });
    const preserved = readFileSync(f.stateFile()), projectHash = hash(f.projectRoot.toLowerCase());
    assert.equal(existsSync(path.join(f.dataRoot, "reviews", `${projectHash}.lock`)), true, "The original project lock survives its uncertain owner's exit");
    const reopened = new ProjectUndo(f.dataRoot, f.guard), preview = await reopened.preview(f.project);
    assert.equal(preview.status, "needs-reconcile");
    assert.equal(preview.files.find(file => file.relative === "a.txt").status, "restored");
    await assert.rejects(reopened.restore(f.project, preview.revision), { message: "PROJECT_UNDO_RECONCILE_REQUIRED" });
    assert.deepEqual(f.calls, []);
    assert.deepEqual(readFileSync(f.stateFile()), preserved);
    assert.equal(readFileSync(path.join(f.projectRoot, "a.txt"), "utf8"), "a0");
    assert.equal(readFileSync(path.join(f.projectRoot, "b.txt"), "utf8"), "SYNTHETIC_UNCERTAIN_PARTIAL_WRITE");
    assert.equal(readFileSync(path.join(f.projectRoot, "c.txt"), "utf8"), "c1");
    passed = true;
  } finally {
    clearTimeout(timer);
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    if (passed && (!child || child.exitCode !== null || child.signalCode !== null)) f.cleanup();
    else console.log("Retained project-undo uncertainty fixture:", path.basename(f.root));
  }
});
