import { createHash } from "node:crypto";
import type { Chat } from "../../shared/contracts.js";
import { objectives, needsAttention, prerequisiteGaps, type GoalStatus, type TaskPhase, type StepView } from "../../shared/task-plan.js";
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
  let priorKey:string|undefined;
  if (inherited) {
    const previous = chat.messages.slice(0,-1).findLast(m => m.role === "user");
    if (!previous || !isObject(prior) || typeof prior.id !== "string") return;
    const original = chat.messages.find(m => m.id === prior.id);
    if (original?.role !== "user" || typeof original.text !== "string" || typeof prior.hash!=="string" ||
        prior.hash !== binding(original.id, original.text, previous.id)) return;
    source = original;
    priorKey = prior.hash;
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
  return { pointer, view, prompt, goals, priorKey, allowRecheck:allowsRecheck(source.text) };
}

// Do not expand an optional, conditional or explicitly staged request into
// an automatic correction. Keep its local evidence visible for review.
function allowsRecheck(text:string){
  // A ban on editing tests or configuration applies to every listed category.
  // Keep disjunctions elsewhere conservative, including optional edits.
  text=text.replace(/(?:不要|禁止|不得)(?:修改|改动|改)(?:测试|文档|配置)(?:[、或](?:测试|文档|配置))+(?=[，。！；\s]|$)/g,"");
  return !/可选|或者|二选一|或|如果|若|按需|视情况|跳过|先不|每轮|下轮|下一轮|暂时|暂停|停止|(?:不|禁止|勿)(?:要|得)?(?:再|自动)?(?:重试|纠错|修复|复测|继续)|禁止重跑|只(?:做|改|运行|检查|读)|等(?:我|待)|\b(?:or|if|unless|optional|skip|only|stop|pause|later|next turn|(?:do not|never|don\x27t) (?:retry|repair|continue|rerun))\b/i.test(text);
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
// Only explicit backward references can establish ordering. No file names
// or free text become system instructions, even in numbered requests.
function classifyStep(goal:string,index:number,verification?:string) {
  const prefix=/^(?:(?:在)?第\s*\d{1,2}(?:\s*[项步]?\s*[、和与及]\s*第?\s*\d{1,2}){0,11}\s*[项步](?:都|均)?(?:完成|通过)之?后|完成第\s*\d{1,2}\s*[项步]后|after\s+steps?\s+\d{1,2}(?:\s*(?:,\s*(?:and\s+)?|and\s+)\d{1,2}){0,11}\b(?!\s*(?:,|and)\s*\d))[，,\s]*/i.exec(goal);
  const refs=prefix?.[0].match(/\d+/g)?.map(Number)??[];
  const after=refs.length && new Set(refs).size===refs.length && refs.every(n=>n>=1 && n<=index)
    ? refs.length===1 ? refs[0] : refs : undefined;
  const action=intent(after && prefix?goal.slice(prefix[0].length):goal,verification);
  const kind:StepView["kind"]=action.kind==="test"?"verify":
    ["keep","retain"].includes(action.kind)?"protect":
    ["create","edit","delete"].includes(action.kind)?"edit":action.kind==="inspect"?"inspect":"other";
  const view:StepView=after?{kind,after}:{kind};
  return {...action,view,requiresPass:!!after && /通过之?后/.test(prefix![0])};
}
export function planSteps(goals:string[],verification?:string) {
  const steps=goals.map((goal,i)=>classifyStep(goal,i,verification).view);
  const groups=["inspect","edit","protect","verify"].flatMap(kind=>{
    const ids=steps.flatMap((step,i)=>step.kind===kind?["#"+(i+1)]:[]);
    return ids.length?[kind+" "+ids.join(",")]:[];
  });
  const order=steps.flatMap((s,i)=>s.after?["#"+(i+1)+" after #"+[s.after].flat().join(" and #")]:[]);
  const stages=steps.flatMap((s,i)=>s.kind==="verify" && steps.slice(0,i).some(p=>p.kind==="edit") &&
    steps.slice(i+1).some(p=>p.kind==="edit") ? ["#"+(i+1)] : []);
  return {steps,instruction:[
    groups.length?"Suggested roles by item: "+groups.join(". ")+". Follow the original requirements.":"",
    stages.length?"Intermediate checks "+stages.join(", ")+": verify the preceding changes before editing later targets. Do not batch edits across a requested check.":"",
    order.length?"Explicit order: "+order.join(", ")+". Check prerequisites before dependent work. Report unresolved prerequisites.":""
  ].filter(Boolean).join(" ")};
}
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
// Only digests from reviewed, fully applied Flash changes survive unrelated
// turns. Receipts are hints, never verification, permission or a skip list.
type Receipt={id:string;expected:string|null;at:number;group?:string;repaired?:true};
const receiptLimit=24;
function receipts(chat:Chat,scope:string):Receipt[]{
  const saved=chat.projectMemory;
  if(chat.provider!=="deepseek" || !isObject(saved) || !Array.isArray(saved.rows) || saved.rows.length>receiptLimit)return [];
  const rows:Receipt[]=[];
  for(const row of saved.rows){
    if(!isObject(row) || !validHash(row.id) || !(row.expected===null || validHash(row.expected)) ||
      typeof row.at!=="number" || !Number.isSafeInteger(row.at) || row.at<0 || rows.some(r=>r.id===row.id))return [];
    if(row.group!==undefined && !validHash(row.group) || row.repaired!==undefined && row.repaired!==true)return [];
    rows.push({id:row.id,expected:row.expected,at:row.at,...(row.group?{group:row.group}:{}),...(row.repaired?{repaired:true}:{})});
  }
  return saved.binding===receiptBinding(chat,scope,rows)?rows:[];
}
function receiptBinding(chat:Chat,scope:string,rows:Receipt[]){
  return digest(["applied-v1",chat.projectId,chat.id,chat.provider,chat.model,scope,rows]);
}
export function rememberApplied(chat:Chat,scope:string,changes:readonly {relative:string;after:string|null}[]){
  if(!scope || chat.provider!=="deepseek" || chat.mode!=="write" || chat.error || chat.execution!=="ended" ||
    chat.verification!=="passed" || !changes.length || changes.length!==chat.changes.length ||
    chat.changes.some(c=>c.status!=="applied" || c.appliedHunks && c.appliedHunks.selected!==c.appliedHunks.total) ||
    changes.some(c=>!chat.changes.some(change=>change.relative===c.relative) || c.after!==null && !validHash(c.after)))return;
  const byId=new Map(receipts(chat,scope).map(r=>[r.id,r]));
  const at=Date.now();
  const group=digest([chat.id,scope,at,changes.map(c=>[c.relative,c.after])]);
  for(const change of changes){
    const id=digest(change.relative.toLowerCase());
    byId.delete(id);
    byId.set(id,{id,expected:change.after,at,group,...(chat.stats?.plan?.repair?.versions?{repaired:true}:{})});
  }
  const rows=[...byId.values()].slice(-receiptLimit);
  chat.projectMemory={rows,binding:receiptBinding(chat,scope,rows)};
}
export function recallApplied(chat:Chat,chats:readonly Chat[],scope:string,subdir:string|undefined,files:readonly SnapshotEntry[],goals:string[]){
  if(!scope || chat.provider!=="deepseek" || chat.mode!=="write")return;
  const prefix=subdir?subdir.toLowerCase()+"/":"";
  const targets=goals.map((goal,i)=>namedFiles(classifyStep(goal,i).targets).map(n=>n.startsWith(prefix)?n:prefix+n));
  if(!targets.some(t=>t.length))return;
  const latest=new Map<string,Receipt>();
  for(const other of chats){
    if(other.projectId!==chat.projectId || other.provider!==chat.provider || other.model!==chat.model)continue;
    for(const row of receipts(other,scope)){
      const old=latest.get(row.id);
      if(!old || old.at<row.at)latest.set(row.id,row);
    }
  }
  const current=new Map(files.map(f=>[f.relative.toLowerCase(),f.sha256]));
  const matched:number[]=[],drifted:number[]=[];
  targets.forEach((names,i)=>{
    const states=names.map(n=>{
      const old=latest.get(digest(n));
      return old && old.expected===(current.get(n)??null)?1:old?-1:0;
    });
    if(states.includes(-1))drifted.push(i+1);
    else if(states.length && states.every(s=>s===1))matched.push(i+1);
  });
  if(!matched.length && !drifted.length)return;
  const list=(ids:number[])=>ids.map(i=>"#"+i).join(",");
  // Learn co-edits only from reviewed groups. Rerank existing in-scope
  // snapshot entries, never resolve a path from persisted metadata.
  const named=new Set(targets.flat());
  const groups=new Set<string>();
  let repaired=false;
  for(const n of named){
    const old=latest.get(digest(n));
    if(!old?.group || !old.expected || old.expected!==current.get(n))continue;
    groups.add(old.group);
    if(old.repaired)repaired=true;
  }
  const related:string[]=[];
  if(groups.size)for(const file of files){
    const n=file.relative.toLowerCase();
    if(!n.startsWith(prefix) || named.has(n))continue;
    const old=latest.get(digest(n));
    if(old?.group && groups.has(old.group) && old.expected===file.sha256)related.push(file.relative);
    if(related.length===6)break;
  }
  return {matched,drifted,related,repaired,instruction:[
    "Prior applied project changes (advisory only).",
    matched.length?"Named files still match the reviewed revisions for "+list(matched)+".":"",
    drifted.length?"Named files differ from reviewed revisions for "+list(drifted)+". Inspect and preserve intervening changes.":"",
    related.length?"Some files changed together in a prior review. Check for related callers and tests before editing.":"",
    repaired?"A related change previously needed multiple passes. Allow time to retest and isolate regressions.":"",
    "Recheck current requirements and tests. No item is complete based on this history."
  ].filter(Boolean).join(" ")};
}

// Continuations also need the original baseline, bound to the immediately
// preceding plan and its physical scope.
type MemoryKey = {key:string; priorKey?:string|undefined; checkpoint?:unknown};
type Versions = {id:string; original:string|null; expected:string|null};
const validHash=(v:unknown):v is string=>typeof v==="string" && /^[a-f0-9]{64}$/.test(v);
function rememberedTargets(memory:MemoryKey|undefined,goals:string[]) {
  const saved=memory?.checkpoint;
  if(!validHash(memory?.priorKey) || !isObject(saved) || !Array.isArray(saved.files) || saved.files.length>64)return;
  const files=new Map<string,Versions>();
  for(const row of saved.files){
    if(!isObject(row) || !validHash(row.id) || files.has(row.id) ||
      !(row.original===null || validHash(row.original)) || !(row.expected===null || validHash(row.expected)))return;
    files.set(row.id,{id:row.id,original:row.original,expected:row.expected});
  }
  if(saved.binding===digest([memory.priorKey,goals,[...files.values()]]))return files;
}
export function priorGoalEvidence(chat:Chat) {
  const plan=chat.stats?.plan;
  if(chat.execution!=="ended" || plan?.revised || chat.verification!=="passed" ||
    chat.changes.some(c=>c.status!=="applied" || c.appliedHunks && c.appliedHunks.selected!==c.appliedHunks.total))return;
  return plan?.checkpoint;
}
export function goalAudit(goals:string[], initial:readonly SnapshotEntry[], scope?:string, inherited=false, verificationCommand?:string, memory?:MemoryKey) {
  const prefix=scope ? scope.toLowerCase()+"/" : "";
  const before=new Map(initial.filter(f=>f.relative.toLowerCase().startsWith(prefix)).map(f=>[f.relative.toLowerCase(),f.sha256]));
  const previous=inherited?rememberedTargets(memory,goals):undefined;
  const anchors=new Map<string,string|null>();
  const drift=new Map<string,Versions>();
  const groups=goals.map((goal,index)=>{
    const {kind,targets,view,requiresPass}=classifyStep(goal,index,verificationCommand);
    const names=new Set<string>();
    let unresolved=false;
    for(const name of namedFiles(targets)){
      const path=name.startsWith(prefix)?name:prefix+name;
      const old=previous?.get(digest(path));
      if(!before.has(path) && kind!=="create" && !old){unresolved=true;continue;}
      names.add(path);
      const actual=before.get(path)??null;
      if(inherited && old && old.expected!==actual)drift.set(path,old);
      if(!inherited)anchors.set(path,actual);
      else if(old && old.expected===actual)anchors.set(path,old.original);
    }
    return {kind,names:[...names],unresolved,after:view.after,requiresPass};
  });
  const edits=groups.flatMap((g,i)=>["edit","create","delete"].includes(g.kind)?[i]:[]);
  const firstEdit=edits[0]??-1;
  const retest=firstEdit>=0 && groups.slice(firstEdit+1).some(g=>g.kind==="test");
  const prechecks=groups.flatMap((g,i)=>g.kind==="test" && i<firstEdit?[i]:[]);
  const needsPass=prechecks.some(i=>groups.some(g=>g.requiresPass && [g.after].flat().includes(i+1)));
  const stages=groups.flatMap((g,i)=>{
    if(g.kind!=="test")return [];
    const prior=edits.filter(j=>j<i),later=edits.filter(j=>j>i);
    return prior.length && later.length ? [{i,prior,later}] : [];
  });
  // Per live turn only. A read, sealing or restoring a chat cannot create
  // evidence of a passing check on an earlier version.
  const observed=new Set<number>();
  return (current:readonly SnapshotEntry[], verified:boolean, baselineRecorded:boolean|"passed"=false, checkedNow=false)=>{
    const after=new Map(current.map(f=>[f.relative.toLowerCase(),f.sha256]));
    const counts:string[]=[];
    const results=groups.map(({kind,names,unresolved},i):GoalStatus=>{
      if(prechecks.includes(i)){
        if(!retest || needsPass)return baselineRecorded==="passed"?"prechecked":"unchecked";
        return baselineRecorded?"baseline":"unchecked";
      }
      if(kind==="test")return verified?"checked":"unchecked";
      if(!names.length)return "unknown";
      const editedNow=names.filter(name=>before.get(name)!==after.get(name));
      if(!unresolved)counts.push("#"+(i+1)+" "+editedNow.length+"/"+names.length);
      if(names.some(name=>drift.has(name))){
        if(kind==="keep" && editedNow.length || kind==="retain" && editedNow.some(name=>!after.has(name)))return "conflict";
        return "drift";
      }
      const tracked=names.every(name=>anchors.has(name));
      const changed=tracked?names.filter(name=>anchors.get(name)!==(after.get(name)??null)):editedNow;
      if(kind==="keep")return changed.length?"conflict":unresolved?"unknown":"preserved";
      if(kind==="retain"){
        if(changed.some(name=>!after.has(name)))return "conflict";
        return changed.length || unresolved?"unknown":"preserved";
      }
      if(kind==="inspect"||kind==="other"||!tracked && changed.length<names.length)return "unknown";
      const matches=changed.filter(name=>kind==="delete"?!after.has(name):
        kind==="create"?(tracked?anchors.get(name)===null:!before.has(name))&&after.has(name):after.has(name));
      if(matches.length===names.length)return unresolved?"unknown":editedNow.length?"changed":"retained";
      return matches.length?"partial":"missing";
    });
    for(const {i,prior,later} of stages){
      // A partially edited later group is already past the requested boundary.
      // Ambiguous, shared or drifted targets never earn a stage pass by inference.
      if(checkedNow && verified && prior.every(j=>results[j]==="changed" || results[j]==="retained") &&
        later.every(j=>{
          const g=groups[j]!;
          return !g.unresolved && g.names.length>0 && g.names.every(name=>
            anchors.has(name) && anchors.get(name)===(after.get(name)??null) && before.get(name)===after.get(name));
        }))observed.add(i);
      results[i]=observed.has(i)?"stage":"unobserved";
    }
    const missed=stages.flatMap(({i})=>observed.has(i)?[]:["#"+(i+1)]);
    const gaps=results.flatMap((status,i)=>needsAttention(status)?["#"+(i+1)+" "+status]:[]);
    const prerequisites=prerequisiteGaps(groups,results);
    const blocked=prerequisites.flatMap((prior,i)=>prior.length?["#"+(i+1)+" after #"+prior.join(" and #")]:[]);
    const carried=results.flatMap((s,i)=>s==="retained"?["#"+(i+1)]:[]);
    const drifted=results.flatMap((s,i)=>s==="drift"?["#"+(i+1)]:[]);
    const pending=results.flatMap((s,i)=>s==="partial"||s==="missing"?["#"+(i+1)]:[]);
    const continuity=previous?[
      carried.length?"Previously applied changes still present for "+carried.join(", ")+". Do not redo those operations.":"",
      drifted.length?"Files changed externally for "+drifted.join(", ")+". Inspect the current version and preserve user edits. Do not restore old content.":"",
      pending.length?"Recheck outstanding items "+pending.join(", ")+" against current files.":""
    ].filter(Boolean).join(" "):"";
    const ambiguous=groups.flatMap(({names,unresolved},i)=>unresolved && names.length?["#"+(i+1)]:[]);
    // Recompute from the current snapshot. Address conflicts before missing
    // edits and surface the unresolved roots instead of blocked descendants.
    const conflicts=results.flatMap((v,i)=>v==="conflict"?[i+1]:[]);
    const boundary=stages.find(s=>!observed.has(s.i))?.i ?? results.length;
    const open=results.flatMap((v,i)=>i<boundary && (v==="missing" || v==="partial")?[i+1]:[]);
    if(!open.length && boundary<results.length)open.push(boundary+1);
    const next=[...new Set((conflicts.length?conflicts:open).flatMap(id=>
      !conflicts.length && prerequisites[id-1]?.length ? prerequisites[id-1]!:[id]))].slice(0,3);
    const guidance=[
      next.length?"Re-evaluate next: "+next.map(id=>"#"+id).join(", ")+". Respect prerequisite order and protected files.":"",
      continuity,
      missed.length?"Intermediate pass unconfirmed for "+missed.join(", ")+". A later pass cannot prove it. Report gaps without reverting changes or replaying prior operations.":"",
      blocked.length?"Check unresolved prerequisites first: "+blocked.join(", ")+".":"",
      counts.length?"Named files differing from this turn's baseline by item: "+counts.join(", ")+".":"",
      ambiguous.length?"Some named files could not be matched for "+ambiguous.join(", ")+". Report uncertainty. Do not assume these paths should be created.":"",
      gaps.length?"Possible omissions or constraints to recheck: "+gaps.join(", ")+". Compare with the actual request before summarizing. Fix only confirmed gaps, then retest. Report unresolved items.":"",
      counts.length?"Unchanged files may be intentional. A diff is not proof of behavior.":""
    ].filter(Boolean).join(" ");
    // A green check on a later turn cannot make an external edit our own.
    // Carry the last confirmed pair, never adopt the changed file as expected.
    const files=verified && memory && anchors.size+drift.size<=64 ? [
      ...[...anchors].map(([name,original])=>({id:digest(name),original,expected:after.get(name)??null})),
      ...drift.values()
    ]:[];
    const checkpoint=files.length && memory ? {files,binding:digest([memory.key,goals,files])}:undefined;
    const reviewOmission=verified && !inherited && !missed.length && !results.includes("unchecked") && !results.includes("conflict") && goals.every(allowsRecheck) &&
      groups.some(({kind,names,unresolved},i)=>kind==="edit" && !prerequisites[i]?.length && !unresolved && names.length>0 &&
        (results[i]==="missing" || results[i]==="partial") && names.every(name=>after.has(name)) &&
        !groups.some(g=>(g.kind==="keep" || g.kind==="delete") && g.names.some(name=>names.includes(name))));
    return {results,guidance,continuity,checkpoint,reviewOmission,next};
  };
}

// Recheck only an unqualified success claim. An explicit limitation, refusal,
// partial result, question or tool response must not be turned into more work.
export function claimsCompletion(output:unknown, includeTestClaim=false){
  if(!Array.isArray(output))return false;
  const messages=output.filter(item=>isObject(item) && item.type==="message");
  if(messages.length!==1)return false;
  const message=messages[0];
  if(message.role!=="assistant" || message.status!=="completed" || !Array.isArray(message.content) ||
    message.content.length!==1 || message.content[0]?.type!=="output_text")return false;
  const text=message.content[0].text;
  return typeof text==="string" && text.length<=80 && (
    includeTestClaim && /^(?:(?:所有|全部)?测试(?:均|都)?(?:已|全部)?通过|all tests (?:have )?passed)[。.!！]?$/i.test(text.trim()) ||
    /^(?:(?:所有|全部)(?:任务|需求|要求|修改|事项)?(?:均|都)?已?完成|已全部完成|已完成(?:全部|所有)(?:任务|需求|要求|修改|事项)|all (?:items|tasks|changes|requirements) (?:are |have been )?(?:done|complete|completed|implemented))[。.!！]?$/i.test(text.trim()));
}
export function targetProgress(goals:string[],initial:readonly SnapshotEntry[],scope?:string){
  const audit=goalAudit(goals,initial,scope);
  return (current:readonly SnapshotEntry[])=>audit(current,true).guidance;
}

const hints: Record<TaskPhase,string> = {
  baseline: "Run the configured baseline before changes.",
  inspect: "Locate the affected entry points and tests together. Reuse evidence already available.",
  edit: "Address dependent items in order. Group related minimal edits. Preserve intermediate values, units and sign conventions. Fix the incorrect operation where its result is used instead of compensating elsewhere. Reserve a check and a repair if possible.",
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
