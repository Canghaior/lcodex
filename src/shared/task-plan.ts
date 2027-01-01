export const phaseNames = {
  baseline: "复现与基线", inspect: "定位相关实现", edit: "分步修改",
  verify: "验证当前修改", repair: "排查剩余失败", review: "核对需求和差异"
} as const;
export type TaskPhase = keyof typeof phaseNames;
export const goalLabels = {
  baseline:"已记录首次测试结果", changed:"有对应改动", preserved:"指定文件未变", checked:"配置验证通过",
  missing:"未见所需改动", partial:"部分文件未改", conflict:"与保留要求冲突",
  retained:"此前已应用的改动仍在", drift:"文件已变化，需重新核对",
  prechecked:"修改前验证通过", stage:"中间版本曾通过配置验证", unobserved:"未确认该阶段单独通过验证",
  unchecked:"缺少通过的验证", unknown:"需核对实际效果"
} as const;
export type GoalStatus = keyof typeof goalLabels;
export const stepLabels={inspect:"分析",edit:"修改",protect:"保护",verify:"验证",other:"核对"};
export type StepView={kind:keyof typeof stepLabels; after?:number|number[]};
export type PlanView = { messageId: string; inherited: boolean; phase: TaskPhase; results?:GoalStatus[]; revised?:true;
  next?:number[]; repair?:{versions:number;improving:boolean;unchanged:number;rechecks:number};
  projectRecall?:{matched:number[];drifted:number[];related?:number;repaired?:true}; checkpoint?:unknown; rechecked?:true; steps?:StepView[] };
export const needsAttention = (value:GoalStatus) => ["missing","partial","conflict","unchecked","unobserved"].includes(value);
// Only walk backwards through explicit references. Keep the original
// per-item evidence even if a prerequisite still needs review.
export function prerequisiteGaps(steps:readonly {after?:StepView["after"]}[],results:readonly GoalStatus[]){
  const gaps:number[][]=[];
  for(let i=0;i<results.length;i++){
    const after=steps[i]?.after;
    const roots=new Set<number>();
    for(const prior of Array.isArray(after)?after.slice(0,12):[after]){
      if(!prior || !Number.isInteger(prior) || prior<1 || prior>i)continue;
      const value=results[prior-1]!;
      const upstream=gaps[prior-1]!;
      if(upstream.length)upstream.forEach(n=>roots.add(n));
      else if(needsAttention(value) || value==="unknown" || value==="drift")roots.add(prior);
    }
    gaps.push([...roots].sort((a,b)=>a-b));
  }
  return gaps;
}
export function outstanding(plan:PlanView|undefined) {
  if(plan?.revised || !Array.isArray(plan?.results) || plan.results.length>12)return 0;
  const roots=new Set(prerequisiteGaps(plan.steps??[],plan.results).flat());
  return plan.results.filter((s,i)=>s==="drift" || needsAttention(s) || roots.has(i+1)).length;
}

// Recognize independent requests without cutting a filename, quoted label,
// inline code or a parenthesized example in two. Never execute any clause.
const startsStep = /^(?:请|并且|同时|顺便|还要|并|也|再|然后|接着|最后|另外|先|之后|还|需要|要|把|将){0,4}(?:修改|改进|优化|更新|补充|增加|新增|添加|支持|实现|修复|移除|删除|重构|调整|完善|改造|重写|新建|创建|编写|检查|查看|分析|定位|读取|复现|验证|运行|执行|测试|保留|保持|不要|不改|禁止|不得|确保|给出|输出|总结|改|跑)|^(?:(?:and|also|then|finally|please)\s+){0,4}(?:add|create|implement|fix|update|change|remove|delete|refactor|edit|run|test|verify|check|inspect|keep|preserve|do not|report)\b/i;
function proseSteps(text:string,ordered=false){
  const pairs:Record<string,string>={'"':'"',"'":"'","\x60":"\x60","“":"”","‘":"’","（":"）","(":")","[":"]","《":"》"};
  const stack:string[]=[];
  const parts:string[]=[];
  let start=0;
  let number=0;
  for(let i=0;i<text.length;i++){
    const c=text[i]!;
    if(c==="\\" && stack.length){i++;continue;}
    if(c===stack.at(-1)){stack.pop();continue;}
    if(stack.length && ![")","）","]"].includes(stack.at(-1)!))continue;
    if(c==="'" && /[a-z]/i.test(text[i-1]??"") && /[a-z]/i.test(text[i+1]??""))continue;
    if(Object.hasOwn(pairs,c)){stack.push(pairs[c]!);continue;}
    if(stack.length)continue;
    if(ordered){
      if(i && !/[\s，,；;。]/.test(text[i-1]!))continue;
      const marker=/^(\d{1,2})[.、)）](?!\d)\s*/.exec(text.slice(i));
      if(!marker)continue;
      if(Number(marker[1])!==++number)return [];
      if(number>1)parts.push(text.slice(start,i).trim().replace(/[，,；;。]$/,"").trim());
      start=i+marker[0].length;
      i=start-1;
      continue;
    }
    const boundary="，,。；;\n".includes(c) || c==="." && /\s/.test(text[i+1]??"");
    const join=!boundary && /^(?:并且|同时|然后|接着|并|以及|再(?=修|改|测|验|跑|执)| and )/i.exec(text.slice(i));
    if(!boundary && !join)continue;
    const end=join ? i+join[0].length : i+1;
    const head=text.slice(start,i).trim(),tail=text.slice(end).trimStart();
    if(head.length<2 || !tail || !(c==="；" || startsStep.test(tail) || /^(?:然后|接着|最后|then\b|finally\b)/i.test(tail)))continue;
    if(join && (!startsStep.test(head) || /^(?:禁止|不要|不得|不改|do not)/i.test(head)))continue;
    parts.push(head);
    start=end;i=end-1;
  }
  if(stack.length)return [];
  parts.push(text.slice(start).trim());
  return parts;
}

// Keep the complete original message as the authority. Split only explicit
// lists and ordered prose. Never parse code blocks or a screenshot transcript.
export function objectives(text: string): string[] {
  if (typeof text !== "string" || text.length > 3000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]|~~~|\x60\x60\x60|本机测量 · |截图分析结果|从截图提取的视觉参考/.test(text)) return [];
  const lines = text.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const list = /^(?:[-*•] +|(\d{1,2})[.、)）](?!\d)\s*|(十一|十二|[一二三四五六七八九十])、)/;
  const listed = lines.filter(s => list.test(s));
  let parts: string[];
  if(lines.length===1 && /^1[.、)）](?!\d)/.test(lines[0]!) && !/[{}<>]/.test(text)){
    parts=proseSteps(lines[0]!,true);
  } else if (listed.length >= 2) {
    // Item references are positional. Never renumber a skipped, repeated
    // or mixed bullet and numbered list into a different dependency.
    const chinese=["一","二","三","四","五","六","七","八","九","十","十一","十二"];
    const markers=listed.map(line=>list.exec(line)!);
    if(markers.some(m=>m[1] || m[2]) &&
      markers.some((m,i)=>m[1] ? Number(m[1])!==i+1 : !m[2] || m[2]!==chinese[i]))return [];
    parts = [];
    for (const line of lines) {
      if (list.test(line)) parts.push(line.replace(list, "").trim());
      else if (parts.length) parts[parts.length - 1] += " " + line;
    }
  } else if (!listed.length && !/[{}<>]/.test(text)) {
    parts = proseSteps(text.trim());
  } else return [];
  return parts.length >= 2 && parts.length <= 12 && parts.every(s => s.length >= 2 && s.length <= 360) ? parts : [];
}
