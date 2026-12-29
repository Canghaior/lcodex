import { createHash } from "node:crypto";
import type { Chat } from "../../shared/contracts.js";
import { objectives, needsAttention, type GoalStatus, type TaskPhase } from "../../shared/task-plan.js";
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
function intent(goal:string, verificationCommand?:string){
  const action=goal.replace(/^(?:(?:然后|接着|最后|同时|请|先|再|并且|并|还要|另外|顺便|需要|把|将)\s*|(?:please|finally|then|also|and)\s+){0,5}/i,"");
  // A green unit test does not verify an unrelated build, visual requirement
  // or a second command. Recognize generic checks and the exact command only.
  const check=action.replace(/^(?:运行|执行|跑|run\b)\s*/i,"").replace(/[。！!.]$/,"").trim();
  if(/^(?:测试|验证|复测|配置的验证命令|配置验证|tests?|verify|checks?)$/i.test(check) ||
    verificationCommand && (check===verificationCommand || check==="\x60"+verificationCommand+"\x60"))return {kind:"test",targets:""};
  // Strip exactly one matched verb, including when the first filename
  // immediately follows it. Never strip action words inside the path.
  for(const [kind,pattern] of directives){
    const verb=pattern.exec(action);
    if(!verb)continue;
    const targets=action.slice(verb[0].length);
    const within=/\.[a-z0-9]+["'\x60”’]?\s*(?:文件)?(?:中|里|内|的)|\b(?:from|in)\s+/i.test(targets);
    return {kind:within && (kind==="delete" || kind==="create")?"edit":kind,targets};
  }
  return {kind:"other",targets:goal};
}
const directives=[
  ["keep",/^(?:保留|保持|不动|不改|(?:不要|禁止|不得)(?:修改|更改|改动|改)|keep\b|preserve\b|do not (?:edit|change|modify)\b)/i],
  ["retain",/^(?:(?:不要|禁止|不得)删除|do not delete\b)/i],
  ["inspect",/^(?:检查|查看|读取|分析|定位|复现|read\b|inspect\b|review\b)/i],
  ["delete",/^(?:删除|移除|delete\b|remove\b)/i],
  ["create",/^(?:新建|创建|新增(?:文件(?=\s))?|添加文件|create\b|add (?:a )?(?:new )?file\b)/i],
  ["edit",/^(?:修复|修改|改进|优化|调整|更新|实现|添加|补充|重构|重写|完善|改造|增加|fix\b|add\b|update\b|change\b|refactor\b|edit\b)/i]
] as const;
// Treat quoted paths as a unit. Bare paths require token boundaries, so
// a basename inside a URL, parent path or absolute path cannot match.
function namedFiles(goal:string) {
  const text=goal.replaceAll("\\","/").toLowerCase().replace(
    /["'\x60“‘][^"'\x60”’\n]+["'\x60”’]|(\.[a-z][a-z0-9]{0,11})\s*(?:以及|和|与|及)(?=\s*[\p{L}\p{N}_@./-]+\.[a-z])/gu,
    (whole,extension)=>extension ? extension+" " : whole);
  const files:string[]=[];
  const pattern=/["'\x60“‘]([^"'\x60”’\n]+)["'\x60”’]|(?<![\p{L}\p{N}_@./:-])([\p{L}\p{N}_@./-]+\.[a-z][a-z0-9]{0,11})(?![\w@/-]|\.[\w/])/gu;
  for(const hit of text.matchAll(pattern)){
    const name=(hit[1]??hit[2]!).replace(/^\.\//,"");
    if(!/^[\p{L}\p{N}_@-][\p{L}\p{N}_@. /-]*\.[a-z][a-z0-9]{0,11}$/u.test(name) ||
      name.split("/").some(segment=>!segment || segment==="." || segment===".." || segment.trim()!==segment))continue;
    files.push(name);
  }
  return files;
}
export function goalAudit(goals:string[], initial:readonly SnapshotEntry[], scope?:string, inherited=false, verificationCommand?:string) {
  const prefix=scope ? scope.toLowerCase()+"/" : "";
  const before=new Map(initial.filter(f=>f.relative.toLowerCase().startsWith(prefix)).map(f=>[f.relative.toLowerCase(),f.sha256]));
  const groups=goals.map(goal=>{
    const {kind,targets}=intent(goal,verificationCommand);
    const names=new Set<string>();
    let unresolved=false;
    for(const name of namedFiles(targets)){
      const path=name.startsWith(prefix)?name:prefix+name;
      if(before.has(path) || kind==="create")names.add(path);
      else unresolved=true;
    }
    return {kind,names:[...names],unresolved};
  });
  return (current:readonly SnapshotEntry[], verified:boolean)=>{
    const after=new Map(current.map(f=>[f.relative.toLowerCase(),f.sha256]));
    const counts:string[]=[];
    const results=groups.map(({kind,names,unresolved},i):GoalStatus=>{
      if(kind==="test")return verified?"checked":"unchecked";
      if(!names.length)return "unknown";
      const changed=names.filter(name=>before.get(name)!==after.get(name));
      if(!unresolved)counts.push("#"+(i+1)+" "+changed.length+"/"+names.length);
      if(kind==="keep")return changed.length?"conflict":unresolved?"unknown":"preserved";
      if(kind==="retain"){
        if(changed.some(name=>!after.has(name)))return "conflict";
        return changed.length || unresolved?"unknown":"preserved";
      }
      if(kind==="inspect"||kind==="other"||inherited && changed.length<names.length)return "unknown";
      const matches=changed.filter(name=>kind==="delete"?!after.has(name):
        kind==="create"?!before.has(name)&&after.has(name):after.has(name));
      if(matches.length===names.length)return unresolved?"unknown":"changed";
      return matches.length?"partial":"missing";
    });
    const gaps=results.flatMap((status,i)=>needsAttention(status)?["#"+(i+1)+" "+status]:[]);
    const ambiguous=groups.flatMap(({names,unresolved},i)=>unresolved && names.length?["#"+(i+1)]:[]);
    const guidance=[
      counts.length?"Named files differing from this turn's baseline by item: "+counts.join(", ")+".":"",
      ambiguous.length?"Some named files could not be matched for "+ambiguous.join(", ")+". Report uncertainty. Do not assume these paths should be created.":"",
      gaps.length?"Possible omissions or constraints to recheck: "+gaps.join(", ")+". Compare with the actual request before summarizing. Fix only confirmed gaps, then retest. Report unresolved items.":"",
      counts.length?"Unchanged files may be intentional. A diff is not proof of behavior.":""
    ].filter(Boolean).join(" ");
    return {results,guidance};
  };
}
export function targetProgress(goals:string[],initial:readonly SnapshotEntry[],scope?:string){
  const audit=goalAudit(goals,initial,scope);
  return (current:readonly SnapshotEntry[])=>audit(current,true).guidance;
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
