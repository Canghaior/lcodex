import { validationShell } from "./test-runtime.js";
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { closeOwnedEngine, spawnOwnedEngine, type TimeoutObservation } from "./owned-engine.js";
import { createRunDirectory } from "./run-directory.js";
import { isolatedEnvironment } from "./isolated-env.js";
import { createProcessTreeFixture, verifyTreeStopped, waitForProcessTree } from "./workflow-lifecycle.js";

const shell = validationShell;
for (const mode of ["explicit-stop", "owner-crash", "parent-exit"] as const) test(`owned job ends all descendants after ${mode}`, { timeout: 20000 }, async () => {
  const run = createRunDirectory("job owner 中文");
  for (const name of ["temp", "profile/local", "profile/roaming"]) mkdirSync(path.join(run.root, name), { recursive: true });
  createProcessTreeFixture(run.root, 4500);
  // When the direct engine exits, its detached descendants still belong to the
  // job. The parent's exit must not make those processes impossible to find.
  if (mode === "parent-exit") writeFileSync(path.join(run.root, "launcher.mjs"), `
import {spawn} from 'node:child_process';import {existsSync} from 'node:fs';
spawn(process.execPath,['process-tree.mjs','parent'],{detached:true,stdio:'ignore'}).unref();
const timer=setInterval(()=>{if(existsSync('pid-grandchild.json')) {clearInterval(timer); process.exit(0);}},20);
`);
  const owner = spawnOwnedEngine({ engine: process.execPath, shell, root: run.root, cwd: run.root,
    env: isolatedEnvironment(run.root, process.env), args: mode === "parent-exit" ? ["launcher.mjs"] : ["process-tree.mjs", "parent"] });
  let errorText = ""; owner.child.stderr.on("data", chunk => { errorText += chunk; }); owner.child.stdout.resume();
  const closed = new Promise<number | null>(resolve => owner.child.once("close", resolve));
  let clean = false;
  try {
    const tree = await waitForProcessTree(run.root);
    if (mode === "explicit-stop") owner.stop();
    if (mode === "owner-crash") owner.child.kill();
    const exit = await closed;
    if (mode !== "owner-crash") {
      assert.equal(exit, 0, errorText);
      assert.deepEqual(owner.result(), { processesEnded: true, forced: mode === "explicit-stop", engineExitCode: mode === "parent-exit" ? 0 : null });
    } else assert.equal(owner.result(), null, "A killed owner cannot certify process exit");
    assert.deepEqual(await verifyTreeStopped(run.root, tree, 4500), { processCount: 3, allEnded: true, noLateWrites: true });
    clean = true;
  } finally { if (owner.child.exitCode === null && owner.child.signalCode === null) { owner.stop(); await closed; } if (clean) run.cleanup(); }
});

test("native watchdog follows the remaining task time and expires even without a host stop", {timeout:30000}, async()=>{
  const run=createRunDirectory("job deadline");
  mkdirSync(path.join(run.root,"temp"));
  const options={engine:process.execPath,shell,root:run.root,cwd:run.root,
    env:isolatedEnvironment(run.root,process.env),args:["-e","setInterval(()=>{},1000)"]};
  assert.throws(()=>spawnOwnedEngine({...options,taskDeadlineMs:Date.now()-1}),/TASK_TIME_LIMIT/);
  const owner=spawnOwnedEngine({...options,taskDeadlineMs:Date.now()+2000});
  owner.child.stdout.resume();owner.child.stderr.resume();
  const code=await new Promise<number|null>(resolve=>owner.child.once("close",resolve));
  assert.equal(code,0);
  assert.deepEqual(owner.result(),{processesEnded:true,forced:true,engineExitCode:null});
  const stop=owner.trace().find(event=>event.phase==="stop-observed");
  assert.ok(stop && stop.elapsedMs>=10000 && stop.elapsedMs<18000);
  run.cleanup();
});

test("owned process preserves UTF-8 stdio and exact quoted arguments", { timeout: 15000 }, async () => {
  const run = createRunDirectory("job stdio 中文"); mkdirSync(path.join(run.root, "temp"));
  writeFileSync(path.join(run.root, "echo.mjs"), "process.stdin.setEncoding('utf8');let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>console.log(JSON.stringify({input:s,args:process.argv.slice(2)})));");
  const args = ["echo.mjs", '空 格\\"quote', "trailing\\"];
  const owner = spawnOwnedEngine({ engine: process.execPath, shell, root: run.root, cwd: run.root, env: isolatedEnvironment(run.root, process.env), args });
  let output = "", errors = ""; owner.child.stdout.on("data", bytes => { output += bytes; }); owner.child.stderr.on("data", bytes => { errors += bytes; });
  const closed = new Promise<number | null>(resolve => owner.child.once("close", resolve));
  owner.child.stdin.end("中文 RPC\n");
  assert.equal(await closed, 0, errors);
  assert.deepEqual(JSON.parse(output), { input: "中文 RPC\n", args: args.slice(1) });
  assert.deepEqual(owner.result(), { processesEnded: true, forced: false, engineExitCode: 0 });
  run.cleanup();
});

test("a certified normal owner exit can finish even when its close notification is withheld", { timeout: 40000 }, async () => {
  const run = createRunDirectory("job close observation");
  mkdirSync(path.join(run.root, "temp"));
  const owner = spawnOwnedEngine({ engine: process.execPath, shell, root: run.root, cwd: run.root,
    env: isolatedEnvironment(run.root, process.env), args: ["-e", "process.exit(0)"] });
  owner.child.stdout.resume(); owner.child.stderr.resume();
  const testExit = new Promise<number | null>((resolve, reject) => { owner.child.once("exit", resolve); owner.child.once("error", reject); });
  const unavailableClose = new Promise<number | null>(() => {});
  let certified = false;
  try {
    assert.equal(await testExit, 0);
    const observations: TimeoutObservation[] = [];
    const ended = await closeOwnedEngine(owner, unavailableClose, snapshot => { observations.push(snapshot); });
    assert.equal(ended.timedOut, true);
    assert.equal(ended.transportClosedByHost, true);
    assert.deepEqual(ended.report, { processesEnded: true, forced: false, engineExitCode: 0 });
    assert.equal(observations.length, 1);
    assert.equal(observations[0]!.exitCode, 0);
    assert.equal(observations[0]!.stopRequested, false);
    assert.deepEqual(observations[0]!.ownerPhases.map(phase => phase.phase), ["engine-started", "engine-exited", "job-empty"]);
    certified = true;
  } finally { if (certified) run.cleanup(); }
});

test("coordinator crash also ends the owner's job without a stop request", { timeout: 20000 }, async () => {
  const run = createRunDirectory("job coordinator 中文");
  for (const name of ["temp", "profile/local", "profile/roaming"]) mkdirSync(path.join(run.root, name), { recursive: true });
  createProcessTreeFixture(run.root, 4500);
  writeFileSync(path.join(run.root, "coordinator.mjs"), `
import {spawnOwnedEngine} from ${JSON.stringify(pathToFileURL(path.resolve("dist/validation/owned-engine.js")).href)};
import {existsSync} from 'node:fs';
const owner=spawnOwnedEngine(${JSON.stringify({ engine: process.execPath, shell, root: run.root, cwd: run.root, env: isolatedEnvironment(run.root, process.env), args: ["process-tree.mjs", "parent"], scriptDirectory: path.resolve("validation") })});
owner.child.stdout.resume();owner.child.stderr.resume();
const timer=setInterval(()=>{if(existsSync('pid-grandchild.json')){clearInterval(timer);process.exit(0);}},20);
`);
  const coordinator = spawn(process.execPath, ["coordinator.mjs"], { cwd: run.root, windowsHide: true, stdio: "ignore" });
  const closed = new Promise<number | null>(resolve => coordinator.once("close", resolve));
  const tree = await waitForProcessTree(run.root);
  assert.equal(await closed, 0);
  assert.deepEqual(await verifyTreeStopped(run.root, tree, 4500), { processCount: 3, allEnded: true, noLateWrites: true });
  run.cleanup();
});

test("completion drain releases same-image descendant pipes only inside the owned job", { timeout: 35000 }, async () => {
  const run = createRunDirectory("job completion pipes 中文"), lateWriteMs = 6000;
  for (const name of ["temp", "profile/local", "profile/roaming"]) mkdirSync(path.join(run.root, name), { recursive: true });
  const fixture = path.join(run.root, "held-pipes.mjs");
  writeFileSync(fixture, `
import {spawn} from 'node:child_process';
import {renameSync,writeFileSync} from 'node:fs';
const ready=(file,value)=>{writeFileSync(file+'.tmp',JSON.stringify(value));renameSync(file+'.tmp',file);};
const role=process.argv[2];
if(role==='outside') {
  process.stdout.write('ready\\n');
  setInterval(()=>process.stdout.write('tick\\n'),40);
} else if(role==='helper') {
  ready('helper-ready.json',{pid:process.pid,started:Date.now()});
  setTimeout(()=>writeFileSync('late-helper.txt','UNEXPECTED_AFTER_DRAIN'),${lateWriteMs});
  setInterval(()=>{},1000);
} else if(role==='engine') {
  const child=spawn(process.execPath,[process.argv[1],'helper'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  let eof=false,closed=false,outEnded=false,errEnded=false;
  const finish=()=>{
    if(eof&&closed&&outEnded&&errEnded) {
      writeFileSync('engine-finished.json',JSON.stringify({eof,closed,outEnded,errEnded}));
      process.exit(0);
    }
  };
  child.once('error',()=>process.exit(2));
  child.stdout.on('end',()=>{outEnded=true;finish();});child.stdout.resume();
  child.stderr.on('end',()=>{errEnded=true;finish();});child.stderr.resume();
  child.once('close',()=>{closed=true;finish();});
  ready('engine-ready.json',{pid:process.pid,childPid:child.pid,started:Date.now()});
  process.stdin.on('end',()=>{eof=true;writeFileSync('task-eof.txt','EOF_OBSERVED');finish();});
  process.stdin.resume();
} else process.exit(2);
`);
  const until = async (condition: () => boolean, message: string, milliseconds = 8000) => {
    const deadline = Date.now() + milliseconds;
    while (!condition() && Date.now() < deadline) await delay(25);
    assert.equal(condition(), true, message);
  };
  const boundedClose = async (closed: Promise<number | null>, milliseconds: number) => {
    let timer: NodeJS.Timeout | undefined;
    try { return await Promise.race([closed, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("FIXTURE_CLOSE_TIMEOUT")), milliseconds); })]); }
    finally { clearTimeout(timer); }
  };
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
  };
  let owner: ReturnType<typeof spawnOwnedEngine> | undefined, ownerClosed: Promise<number | null> | undefined;
  let outside: ReturnType<typeof spawn> | undefined, outsideClosed: Promise<number | null> | undefined;
  let outsideReady = false, outsideTicks = 0, ownerEnded = false, clean = false;
  try {
    // Same executable, deliberately launched separately from the owned Job.
    outside = spawn(process.execPath, [fixture, "outside"], { cwd: run.root, env: isolatedEnvironment(run.root, process.env), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let outsideTail = "";
    outside.stdout!.on("data", (bytes: Buffer) => {
      outsideTail += bytes.toString("utf8");
      const lines = outsideTail.split("\n"); outsideTail = lines.pop()!;
      for (const line of lines) { if (line === "ready") outsideReady = true; if (line === "tick") outsideTicks++; }
    });
    outside.stderr!.resume();
    outsideClosed = new Promise<number | null>((resolve, reject) => { outside!.once("close", resolve); outside!.once("error", reject); });
    void outsideClosed.catch(() => {});
    await until(() => outsideReady, "Unrelated same-image fixture must be running before the owned Job starts");
    owner = spawnOwnedEngine({ engine: process.execPath, shell, root: run.root, cwd: run.root,
      env: isolatedEnvironment(run.root, process.env), args: [fixture, "engine"], enableCompletionDrain: true });
    owner.child.stdout.resume(); owner.child.stderr.resume();
    ownerClosed = new Promise<number | null>((resolve, reject) => {
      owner!.child.once("close", code => { ownerEnded = true; resolve(code); }); owner!.child.once("error", reject);
    });
    void ownerClosed.catch(() => {});
    await until(() => existsSync(path.join(run.root, "engine-ready.json")) && existsSync(path.join(run.root, "helper-ready.json")), "Both owned engine and direct helper must have started");
    const engine = JSON.parse(readFileSync(path.join(run.root, "engine-ready.json"), "utf8")) as { pid: number; childPid: number };
    const helper = JSON.parse(readFileSync(path.join(run.root, "helper-ready.json"), "utf8")) as { pid: number; started: number };
    assert.equal(Number.isSafeInteger(engine.pid) && engine.pid > 0 && Number.isSafeInteger(helper.pid) && helper.pid > 0 && Number.isSafeInteger(helper.started), true);
    assert.equal(engine.childPid, helper.pid, "The held pipes belong to the engine's direct same-image child");
    owner.child.stdin.end();
    await until(() => existsSync(path.join(run.root, "task-eof.txt")), "The engine must observe task EOF before completion drain");
    await delay(150);
    assert.equal(ownerEnded, false, "EOF alone cannot finish the engine while its helper holds both output pipes");
    assert.equal(alive(engine.pid) && alive(helper.pid), true);
    assert.equal(existsSync(path.join(run.root, "engine-finished.json")), false);
    const outsideBefore = outsideTicks;
    owner.drainCompletedHelpers();
    assert.equal(await boundedClose(ownerClosed, 8000), 0);
    const report = owner.result();
    assert.equal(report?.processesEnded, true, "Native owner must certify the complete Job is empty");
    assert.equal(report?.forced, false, "The control drains only helpers and does not force the engine to exit");
    assert.equal(report?.engineExitCode, 0, "Engine exits itself only after child close and both pipe ends");
    assert.equal(report?.helperDrainAttempted, true);
    assert.deepEqual(owner.trace().map(item => item.phase), ["engine-started", "engine-helper-drain", "engine-exited", "job-empty"]);
    assert.deepEqual(JSON.parse(readFileSync(path.join(run.root, "engine-finished.json"), "utf8")), { eof: true, closed: true, outEnded: true, errEnded: true });
    await until(() => !alive(engine.pid) && !alive(helper.pid), "Both owned processes must have ended", 3000);
    await until(() => outsideTicks > outsideBefore + 2, "Independent same-image process must keep producing heartbeats after the drain", 2000);
    assert.equal(outside.exitCode, null); assert.equal(outside.signalCode, null);
    const lateDeadline = helper.started + lateWriteMs + 250;
    if (Date.now() < lateDeadline) await delay(lateDeadline - Date.now());
    assert.equal(existsSync(path.join(run.root, "late-helper.txt")), false, "Reaped helper must not perform its scheduled late write");
    assert.equal(outside.exitCode, null, "Independent same-image process remains alive through the late-write window");
    clean = true;
  } finally {
    // Cleanup uses only ChildProcess objects created by this fixture. Never
    // kill by executable name or by a PID recovered from a fixture file.
    try {
      if (owner && ownerClosed && !ownerEnded) {
        try { owner.stop(); } catch { owner.child.kill(); }
        try { await boundedClose(ownerClosed, 8000); }
        catch { owner.child.kill(); await boundedClose(ownerClosed, 3000); }
      }
    } finally {
      if (outside && outsideClosed) {
        if (outside.exitCode === null && outside.signalCode === null) outside.kill();
        await boundedClose(outsideClosed, 3000);
      }
      if (clean) run.cleanup();
    }
  }
});
