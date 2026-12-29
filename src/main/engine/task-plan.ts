import { createHash } from "node:crypto";
import type { Chat } from "../../shared/contracts.js";
import { objectives, type TaskPhase } from "../../shared/task-plan.js";
import { isObject } from "../../../validation/rpc.js";

const followUp = /^(?:请?继续(?:开发|工作|刚才的任务|上次的任务|未完成的任务|剩余任务|完成剩余任务|按计划执行)?|按原计划继续|continue(?: the (?:plan|task))?|resume)[。.!！]?$/i;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Only keep a reference to an existing user message. Bind to the preceding
// turn and physical project/scope. No model claims, tool outputs or grants.
export function taskPlan(chat: Chat, scope: string, prior?: unknown) {
  const current = chat.messages.at(-1);
  if (current?.role !== "user" || typeof current.text !== "string" || !scope || chat.mode !== "write") return;
  const binding = (id: string, text: string, last: string) =>
    digest([chat.id, chat.projectId, chat.provider, chat.model, scope, id, text, last]);
  const inherited = followUp.test(current.text.trim());
  let source = current;
  if (inherited) {
    const previous = chat.messages.slice(0,-1).findLast(m => m.role === "user");
    if (!previous || !isObject(prior) || typeof prior.id !== "string") return;
    const original = chat.messages.find(m => m.id === prior.id);
    if (original?.role !== "user" || typeof original.text !== "string" ||
        prior.hash !== binding(original.id, original.text, previous.id)) return;
    source = original;
  }
  const goals = objectives(source.text);
  if (!goals.length) return;
  const pointer = { id: source.id, hash: binding(source.id, source.text, current.id) };
  const view = { messageId: source.id, inherited };
  // The reference remains user-level data. Preserve constraints outside the
  // numbered list. It is never interpolated in the trusted phase instruction.
  const prompt = inherited
    ? "此前同一任务的用户原文（仅作历史参考，遵守后续更正，不要重放已执行的操作）\n" +
      JSON.stringify(source.text) + "\n当前用户要求\n" + current.text
    : current.text;
  return { pointer, view, prompt, goals };
}

type SnapshotEntry = {relative:string;sha256:string};

// Report only observable differences for explicitly named files. Never
// turn a name into a path on disk, or equate a change with a satisfied goal.
export function targetProgress(goals: string[], initial: readonly SnapshotEntry[], scope?:string) {
  const allowed = new Map(initial.filter(f=>!scope || f.relative.startsWith(scope+"/"))
    .map(f=>[f.relative.toLowerCase(),f]));
  const groups = goals.map(goal=>{
    const tokens=goal.replaceAll("\\","/").toLowerCase().match(/[\w@./-]+\.[a-z0-9]{1,12}\b/g) ?? [];
    const matches=new Set<SnapshotEntry>();
    for (const token of tokens) {
      const name=token.replace(/^\.\//,"");
      const file=allowed.get(name) ?? (scope ? allowed.get(scope.toLowerCase()+"/"+name) : undefined);
      if (file) matches.add(file);
    }
    return [...matches];
  });
  return (current: readonly SnapshotEntry[]) => {
    const hashes=new Map(current.map(f=>[f.relative,f.sha256]));
    const counts=groups.flatMap((group,i)=>group.length ?
      ["#"+(i+1)+" "+group.filter(f=>hashes.get(f.relative)!==f.sha256).length+"/"+group.length] : []);
    return counts.length ? "Named files differing from this turn's baseline by item: "+counts.join(", ")+
      ". Check scope and constraints before further work. Unchanged files may be intentional." : "";
  };
}

const hints: Record<TaskPhase,string> = {
  baseline: "Run the configured baseline before changes.",
  inspect: "Locate the affected entry points and tests together. Reuse evidence already available.",
  edit: "Address dependent items in order. Group related minimal edits. Reserve a check and a repair if possible.",
  verify: "Check the current change with the configured command before expanding scope.",
  repair: "Keep working fixes. Trace the remaining failure, repair its cause and recheck.",
  review: "Compare each requirement against evidence. A passing command does not establish all goals."
};
export function planInstruction(count: number, phase: TaskPhase, final: boolean, slots: number) {
  if (!Number.isInteger(count) || count < 2 || count > 12) return "";
  const next = final ? "Report each item's evidence and any outstanding work." :
    slots <= 1 ? "Use the remaining slot for a required check if needed. Report unfinished items." : hints[phase];
  return "Task checklist (" + count + " items in user order). " + next +
    " Preserve all constraints. No separate planning call or replay of prior operations.";
}
