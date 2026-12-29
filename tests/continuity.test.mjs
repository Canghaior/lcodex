import test from "node:test";
import assert from "node:assert/strict";
import { fitRequest, reduceReads } from "../dist/src/main/engine/pressure.js";
import { WorkEvidence } from "../dist/src/main/engine/work-evidence.js";
import { SessionProgress } from "../dist/validation/session-progress.js";
import { PROFILES } from "../dist/src/shared/execution.js";
import { estimateReservation } from "../dist/validation/deepseek-request.js";
import { projectIndex } from "../dist/src/main/engine/project-index.js";

test("early development summary requires a passing new edit, never the baseline or a stale check",async()=>{
  let revision="original";
  const work=new WorkEvidence("suite",async()=>revision,[],revision);
  const verify=()=>work.record("suite",true,"ok",0);
  await verify();
  assert.equal(work.currentPatchVerified,false);
  revision="patched";
  await work.record(undefined,true,"",null,true);
  await verify();
  assert.equal(work.currentPatchVerified,true);
  revision="original";
  await work.record(undefined,true,"",null,true);
  assert.equal(work.currentPatchVerified,false);
  await verify();
  assert.equal(work.currentPatchVerified,false);
});

test("bounded index prioritizes named paths, related tests and selected workspace among 1500 names", () => {
  const filler = Array.from({ length: 1500 }, (_, n) => "pkg" + n + "/index.ts");
  const names = [...filler, "pkg999/src/cost.ts", "pkg999/test/cost.spec.ts", "pkg999/new.ts", "pkg999/index.tsx"];
  const result = projectIndex(names, "修复 pkg999\\index.ts，调整 cost.ts", true, "pkg999");
  assert.equal(result[0], "pkg999/index.ts");
  assert.ok(result.includes("pkg999/test/cost.spec.ts"));
  assert.ok(result.includes("pkg999/src/cost.ts"));
  assert.equal(result.length, 80);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 6144);
  assert.deepEqual(projectIndex(names, "cost.ts", false), filler.slice(0, 80));
  const large = Array.from({ length: 80 }, () => "目录".repeat(32) + "/文件.ts");
  assert.ok(Buffer.byteLength(JSON.stringify(projectIndex(large, "", true))) <= 6144);
  assert.deepEqual(projectIndex(["a".repeat(6200), "known.py"], "", true), ["known.py"]);
});

test("pause carries the exact check, invalidates stale success and never refills recovery", async () => {
  const evidence = new WorkEvidence("test", async () => "abc");
  const resume = () => {
    const next = new SessionProgress("test", true, PROFILES.standard);
    next.resumeVerification(evidence.verification);
    return next.instruction(3);
  };
  assert.match(resume(), /No matching verification/);
  await evidence.record("test", true, "ok", 0);
  evidence.invalidateUnless("abc");
  assert.match(resume(), /current content passed/);
  assert.equal(evidence.takeTruncationRetry(), true);
  evidence.invalidateUnless("def");
  assert.match(resume(), /no current successful verification/);
  await evidence.record("test", false, "failure", 7);
  assert.match(resume(), /exit code: 7/);
  assert.equal(evidence.takeTruncationRetry(), false);
});

test("regional retries require a newly checked patch, stay capped and cannot be earned by reverting",async()=>{
  let version="base";
  const e=new WorkEvidence("test",async()=>version,["frame","cards","plot"],version);
  const patch=async v=>{version=v;await e.record(undefined,true,"",null,true);};
  const verify=()=>e.record("test",true,"ok",0);
  await verify();
  assert.equal(e.checkpoints,0);
  assert.equal(e.takeTruncationRetry(),true);
  await patch("a");
  assert.match(e.regionGuidance(false,5),/Check this patch/);
  await e.record("test",false,"failed",1);
  assert.match(e.regionGuidance(false,5),/Repair/);
  assert.equal(e.takeTruncationRetry(),false);
  await patch("fixed");await verify();
  assert.match(e.regionGuidance(true,5),/cards.*single minimal hunk/);
  assert.equal(e.takeTruncationRetry(),true);
  await e.record("Get-Content main.css",true,"data",0);
  await verify();
  assert.equal(e.takeTruncationRetry(),false);
  for(const value of ["base","fixed"]) {await patch(value);await verify();}
  assert.equal(e.checkpoints,1);
  assert.equal(e.takeTruncationRetry(),false);
  await patch("b");await verify();
  e.invalidateUnless("different");
  assert.equal(e.takeTruncationRetry(),false);
  await verify();
  assert.equal(e.takeTruncationRetry(),true);
  await patch("c");await verify();
  assert.equal(e.checkpoints,3);
  assert.equal(e.takeTruncationRetry(),false);
  assert.equal(e.regionGuidance(true,0),"");
});

test("regional guidance is optional and cannot grant retry credit without checks",async()=>{
  const e=new WorkEvidence("",async()=>{throw Error("unexpected capture")},["first","second"]);
  assert.equal(e.takeTruncationRetry(),true);
  await e.record(undefined,true,"",null,true);
  assert.match(e.regionGuidance(false,5),/No configured verification/);
  assert.equal(e.takeTruncationRetry(),false);
  const progress=new SessionProgress("test",true,PROFILES.standard);
  assert.match(progress.instruction(1),/Combine related/);
  assert.doesNotMatch(progress.instruction(1,10,10,true),/Combine related/);
  assert.doesNotMatch(progress.instruction(40,10,10,true),/apply_patch/);
});

test("only unchanged read cycles stall, with a warning before the third pass", async () => {
  for (const width of [2, 3, 4]) {
    const evidence = new WorkEvidence("test", async () => "a");
    const pass = async () => {
      for (let i = 0; i < width; i++) await evidence.record("Get-Content f" + i, true, "v" + i);
    };
    await pass(); await pass();
    assert.equal(evidence.stalled, false);
    assert.match(evidence.guidance, /sequence/);
    await evidence.record("Get-Content f0", true, "changed");
    await pass();
    assert.equal(evidence.stalled, false);
    await evidence.record(undefined, true, "");
    await pass(); await pass();
    assert.equal(evidence.stalled, false);
    await pass();
    assert.equal(evidence.stalled, true);
    await evidence.record("test", true, "ok", 0);
    assert.equal(evidence.stalled, false);
  }
});

const read = (id, cmd, text, code = 0) => [
  { type: "function_call", call_id: id, name: "exec_command", arguments: JSON.stringify({cmd}) },
  { type: "function_call_output", call_id: id, output: "Chunk ID: " + id + "\nWall time: 0.123 seconds\nProcess exited with code " + code + "\nOutput:\n" + text.repeat(4000) },
];
test("dedup ignores timing and chunk IDs only for identical successful reads of the same command", () => {
  const input = [...read("a", "Get-Content a", "x"), ...read("b", "Get-Content b", "x"), ...read("c", "Get-Content a", "x")];
  const copy = reduceReads({input}, 100, true);
  assert.match(copy.input[1].output, /Duplicate read/);
  assert.deepEqual(copy.input.slice(2), input.slice(2));
});

for (const provider of ["deepseek", "openai"]) test(provider + " only trims extra reads when the final body fits", () => {
  const verification = "Get-Content test";
  const input = [{ role: "user", content: "keep directions" }, { type: "reasoning", encrypted_content: "opaque" },
    ...read("a", "Get-Content a", "早"), ...read("b", "Get-Content b", "晚"), ...read("c", verification, "check"),
    ...read("d", "Get-Content d", "fail", 1), ...read("e", "Get-Content e", "z")];
  const request = {input, max_output_tokens: 8192}, saved = structuredClone(request);
  const size = body => Buffer.byteLength(JSON.stringify(body));
  const cost = body => estimateReservation(provider, size(body), input, 8192).reservation;
  const fit = (cap, limit) => fitRequest(request, provider, cap, limit, false, verification);
  assert.equal(fit(262144, cost(request)), request);
  const trimmed = fit(262144, cost(request) - 1);
  assert.ok(cost(trimmed) < cost(request));
  assert.deepEqual(trimmed.input.slice(6), input.slice(6));
  assert.deepEqual(trimmed.input.slice(0, 2), input.slice(0, 2));
  assert.deepEqual(trimmed.input.map(item => item.call_id), input.map(item => item.call_id));
  assert.deepEqual(fit(size(trimmed), null), trimmed);
  assert.equal(fit(262144, cost(trimmed) - 1), request);
  assert.deepEqual(request, saved);
});

test("OpenAI long-context rate threshold includes retained reasoning", () => {
  const input = [{type:"reasoning"}];
  const bytes = 272000 - 8192 - 1024;
  assert.equal(estimateReservation("openai", bytes, input, 8192).reservation, 272000 * 8 + 8192 * 40);
  assert.equal(estimateReservation("openai", bytes + 1, input, 8192).reservation, 272001 * 16 + 8192 * 60);
});
