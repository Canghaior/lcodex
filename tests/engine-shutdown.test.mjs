import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { closeAfterUnload, observeShutdown } from "../dist/src/main/engine/engine-shutdown.js";

test("shutdown waits for completed unload, closed streams and independent owner proof",async()=>{
  const trace=observeShutdown();
  trace.onData(Buffer.from("processor task ex"));
  trace.onData(Buffer.from("ited\noutbound router task exited\nstdio_connection_closed\n"));
  assert.equal(trace.flags.processorExited,true);
  const cases=["complete","not-unloaded","cancelled","missing-stdio","unfinished-input","exited","no-proof"];
  await Promise.all(cases.map(async state=>{
    let enabled=state!=="not-unloaded",attempts=0;
    const stdin=Object.assign(new EventEmitter(),{writableFinished:state!=="unfinished-input"});
    const report={processesEnded:true,forced:false,engineExitCode:0};
    const owner={
      child:{stdin,exitCode:state==="exited"?0:null,signalCode:null},
      result:()=>state==="no-proof"?null:report,
      drainCompletedHelpers(){attempts++;}
    };
    const closing=closeAfterUnload(owner,delay(2450,0),{...trace.flags,stdioClosed:state!=="missing-stdio"},()=>enabled);
    if(state==="cancelled")enabled=false;
    const result=await closing;
    assert.equal(attempts,Number(state==="complete" || state==="no-proof"),state);
    assert.equal(stdin.listenerCount("finish"),0);
    assert.equal(result.report,state==="no-proof"?null:report);
  }));
});
