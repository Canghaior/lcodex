import assert from "node:assert/strict";
import test from "node:test";
import { WorkEvidence, revisionOf } from "../dist/src/main/engine/work-evidence.js";
import { sendBoundedModel } from "../dist/validation/deepseek-request.js";
import { DESKTOP_MODEL } from "../dist/validation/deepseek-model.js";

test("unchanged simple reads retain a successful check but changes and arbitrary shell invalidate it", async () => {
  let revision = "a";
  const evidence = new WorkEvidence("test", async () => revision);
  await evidence.record("test", true, "");
  assert.ok(await evidence.record("Get-Content game.js", true, "code"));
  revision = "b";
  assert.ok(!await evidence.record("Get-Content game.js", true, "code"));
  assert.ok(!evidence.matches("b"));
  await evidence.record("test", true, "");
  assert.ok(evidence.matches("b"));
  await evidence.record("Get-Content game.js; echo x > new", true, "code");
  assert.ok(!evidence.matches("b"));
  await evidence.record("test", true, "");
  await evidence.record(undefined, true, "");
  assert.ok(!evidence.matches("b"));
  await evidence.record("test", false, "");
  assert.ok(!evidence.matches("b"));
});
test("a pass before editing is tracked separately from the latest verification",async()=>{
  const e=new WorkEvidence("check",async()=>"a",[],"a");
  await e.record("check",true,"OK",0);
  assert.equal(e.baselineEvidence,"passed");
  await e.record("check",false,"failure",1);
  assert.equal(e.baselineEvidence,true);
  await e.record(undefined,true,"",null,true);
  await e.record("check",true,"OK",0);
  assert.equal(e.baselineEvidence,true);
});
test("only a confirmed failed configured check after a patch permits a success challenge",async()=>{
  const e=new WorkEvidence("check",async()=>"b",[],"a");
  await e.record("check",false,"failure",1);
  assert.equal(e.baselineRecorded,true);
  assert.equal(e.baselineEvidence,true);
  assert.equal(e.failedAfterPatch,false);
  await e.record(undefined,true,"",null,true);
  await e.record("other",false,"",1);
  assert.equal(e.failedAfterPatch,false);
  await e.record("check",false,"",2);
  assert.equal(e.failedAfterPatch,false);
  await e.record("check",false,"",1);
  assert.equal(e.failedAfterPatch,true);
  await e.record(undefined,true,"",null,true);
  assert.equal(e.failedAfterPatch,false);
  await e.record("check",true,"",0);
  assert.equal(e.failedAfterPatch,false);
  assert.equal(e.currentPatchVerified,true);
});
test("no progress requires four unchanged reads, not repeated checks or changed output", async () => {
  const evidence = new WorkEvidence("test", async () => "same");
  for (let i=0;i<4;i++) await evidence.record("test",true,"ok");
  assert.ok(!evidence.stalled);
  for (let i=0;i<4;i++) await evidence.record("Get-ChildItem",true,String(i));
  assert.ok(!evidence.stalled);
  for (let i=0;i<4;i++) await evidence.record("Get-ChildItem",true,"x");
  assert.ok(evidence.stalled);
  const a = {relative:"a",sha256:"1"}, b = {relative:"b",sha256:"2"};
  assert.equal(revisionOf([a,b],"marker"),revisionOf([b,a],"marker"));
  assert.notEqual(revisionOf([a,b],"marker"),revisionOf([b],"marker"));
});
test("desktop DeepSeek enlarged byte cap is explicit and metered before any HTTP", async () => {
  const seen=[], prices=[];
  const ledger={currency:"CNY",reserve:(_,cost)=>{prices.push(cost);throw Error("TEST_RESERVATION");}};
  const body = {model:DESKTOP_MODEL.id, input:[{role:"user",content:"a".repeat(110000)}],tools:[],
    max_output_tokens:8192, reasoning:{effort:"high"},store:false,stream:true};
  const attempt=()=>sendBoundedModel(ledger,"test","sk-synthetic-context-check",body,
    async()=>{throw new Error("unexpected HTTP")},undefined,262144,"deepseek",e=>seen.push(e),true);
  await assert.rejects(attempt(),/TEST_RESERVATION/);
  assert.equal(prices[0],(seen[0].serializedBytes+1024)*2+8192*8);
  body.input[0].content="b".repeat(262144);
  await assert.rejects(attempt(),/API_INPUT_SIZE_LIMIT/);
  assert.equal(prices.length,1);
  assert.ok(seen[1].blocked);
});

test("a repaired full suite is bound to the final bytes, tool failures and test count", async () => {
  const command = "python.exe -I -B -S -X utf8 -m unittest discover -s tests -v 2>&1 | Select-Object -Last ";
  const before = "Ran 12 tests in 2.1s\n\nFAILED (errors=2)";
  const after = "Ran 12 tests in 1.2s\r\n\r\nOK\r\n";
  const repaired = async (report, unrelated=false) => {
    let version = "first";
    const evidence = new WorkEvidence("", async () => version);
    await evidence.record(command+"60", false, before, 1);
    if (unrelated) await evidence.record("unknown",false,"",1);
    version = "fixed";
    await evidence.record(undefined,true,"",null,true);
    await evidence.record(command+"40",true,report,0);
    return evidence;
  };
  const evidence = await repaired(after);
  assert.equal(evidence.confirmedSuite("fixed",1),command+"40");
  assert.equal(evidence.confirmedSuite("fixed",2),undefined);
  assert.equal(evidence.confirmedSuite("other",1),undefined);
  assert.equal((await repaired(after,true)).confirmedSuite("fixed",2),undefined);
  for (const report of [before,after.replace("12","11"),after.replace("OK","OK (skipped=1)"),"OK"]) {
    const invalid = await repaired(report);
    assert.equal(invalid.suiteObserved,true);
    assert.equal(invalid.confirmedSuite("fixed",1),undefined);
  }
  await evidence.record(undefined,true,"",null,true);
  assert.equal(evidence.confirmedSuite("fixed",1),undefined);
});

test("node suite cannot hide skipped tests, duplicate counts or a different failing command", async () => {
  const report = "# tests 5\n# pass 5\n# fail 0\n# skipped 0\n# cancelled 0\n# todo 0";
  for (const text of [report, report.replace("skipped 0","skipped 1"), report+"\n# fail 1"]) {
    const evidence = new WorkEvidence("", async () => "v");
    await evidence.record("node --test",false,report.replace("fail 0","fail 1").replace("pass 5","pass 4"),1);
    await evidence.record("node --test",true,text,0);
    assert.equal(evidence.confirmedSuite("v",1),text===report ? "node --test" : undefined);
  }
});
