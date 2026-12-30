import { closeOwnedEngine, type spawnOwnedEngine, type TimeoutObservation } from "../../../validation/owned-engine.js";

// Diagnostic strings never become proof of success. They can only enable
// the existing owner's narrowly scoped cleanup for a completed, unloaded turn.
export function observeShutdown() {
  const flags={processorExited:false,outboundExited:false,stdioClosed:false,backgroundTimeout:false,threadTimeout:false};
  let tail="";
  function onData(chunk:Buffer) {
    const text=tail+chunk.toString("utf8");
    flags.processorExited ||= text.includes("processor task exited");
    flags.outboundExited ||= text.includes("outbound router task exited");
    flags.stdioClosed ||= text.includes("stdio_connection_closed");
    flags.backgroundTimeout ||= /timed out waiting.*background/i.test(text);
    flags.threadTimeout ||= /timed out waiting.*thread|thread.*shutdown timed out/i.test(text);
    tail=text.slice(-192);
  }
  return {flags,onData};
}

export async function closeAfterUnload(owner:ReturnType<typeof spawnOwnedEngine>,closed:Promise<number|null>,
  flags:ReturnType<typeof observeShutdown>["flags"],eligible:()=>boolean,onTimeout?:(snapshot:TimeoutObservation)=>void) {
  const {child}=owner;
  let timer:NodeJS.Timeout|undefined;
  const schedule=()=>{
    timer=setTimeout(()=>{
      if(!eligible() || child.exitCode!==null || child.signalCode!==null ||
        !flags.processorExited || !flags.outboundExited || !flags.stdioClosed)return;
      try { owner.drainCompletedHelpers(); } catch { /* Normal Job shutdown remains in force. */ }
    },2100);
  };
  if(eligible()){
    if(child.stdin.writableFinished)schedule();
    else child.stdin.once("finish",schedule);
  }
  try { return await closeOwnedEngine(owner,closed,onTimeout); }
  finally { child.stdin.removeListener("finish",schedule);clearTimeout(timer); }
}
