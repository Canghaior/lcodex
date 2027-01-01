import React,{useState,useEffect} from "react";
import type { Chat } from "../shared/contracts.js";
import { objectives, phaseNames, goalLabels, needsAttention, prerequisiteGaps, stepLabels, outstanding } from "../shared/task-plan.js";

export function ChatTaskLabel({chat}:{chat:Chat}){
  const count=chat.execution==="ended" || chat.execution==="reconcile" ? outstanding(chat.stats?.plan):0;
  return <>
    <span style={{minWidth:0,overflow:"hidden",textOverflow:"ellipsis"}}>{chat.title}</span>
    {count>0 && <span style={{marginLeft:"auto",flexShrink:0,fontSize:11,color:"#925120"}}>{count} 项待核对</span>}
  </>;
}

export function TurnProgress({chat,symbol}:{chat:Chat;symbol:string}) {
  const [now,setNow]=useState(Date.now);
  const stats=chat.stats;
  const interrupted=chat.execution==="reconcile" && !stats?.ended;
  useEffect(()=>{
    if (!stats || stats.ended || interrupted) return;
    const timer=setInterval(()=>setNow(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[stats?.started,stats?.ended,interrupted]);
  if (!stats) return null;
  const seconds=Math.max(0,Math.floor(((stats.ended??now)-stats.started)/1000));
  const current=chat.tools.slice(stats.toolOffset);
  const context=chat.requestContext;
  const plan=chat.messages.slice(stats.messageOffset).reverse().find(m=>m.role==="assistant" && /^\s*[-*] \[[ xX]\] /m.test(m.text));
  const tasks=plan?.text.split("\n").filter(s=>/^\s*[-*] \[[ xX]\] /.test(s)).slice(0,20);
  const totals=chat.changes.map(c=>c.kind);
  const agenda=stats.plan;
  const original=agenda && chat.messages.find(m=>m.role==="user" && m.id===agenda.messageId);
  const goals=original ? objectives(original.text) : [];
  const findings=agenda?.results;
  const evidence=Array.isArray(findings) && findings.length===goals.length &&
    findings.every(s=>typeof s==="string" && Object.hasOwn(goalLabels,s)) ? findings : undefined;
  const gaps=evidence?.filter(needsAttention).length??0;
  const prerequisites=prerequisiteGaps(agenda?.steps??[],evidence??[]);
  const unknown=evidence?.filter(s=>s==="unknown" || s==="drift").length??0;
  const used=stats.available===null?0:stats.used/Math.max(1,stats.used+stats.available);
  return <div className="turn-progress" aria-label="本轮进度">
    {agenda?.revised && <div>暂停后已追加要求，原清单停止判定。请结合追加内容核对结果。</div>}
    {agenda && !agenda.revised && goals.length>0 && Object.hasOwn(phaseNames,agenda.phase) &&
      <details><summary>{agenda.inherited?"沿用上轮要求":"任务拆解"} · {goals.length} 项 · {stats.ended?"最后阶段为":""}{phaseNames[agenda.phase]}
        {gaps>0 && <strong> · {gaps} 项可能遗漏或冲突</strong>}
        {unknown>0 && <> · {unknown} 项需核对效果</>}</summary>
        <ol>{goals.map((goal,i)=>{
          const status=evidence?.[i];
          const step=agenda.steps?.[i];
          const dependency=prerequisites[i];
          return <li key={i}>
            {step && Object.hasOwn(stepLabels,step.kind) && <span>【{stepLabels[step.kind]}】</span>}
            {goal}{status && <span> · {goalLabels[status]}</span>}
            {!!dependency?.length && <strong> · 前置第 {dependency.join("、")} 项待核对</strong>}
          </li>;
        })}</ol>
        {agenda.rechecked && <div>已用当前项目核对上次应用记录。外部改动需重新检查，本轮验证独立计算。</div>}
        <div>按本轮隔离副本核对，文件差异和配置验证不能证明功能已全部实现。请按原始要求验收。</div>
      </details>}
    {tasks?.length ? <details open={!stats.ended}><summary>模型计划 · 以实际验证结果为准</summary>
      {tasks.map((s,i)=><div key={i}>{/\[[xX]\]/.test(s)?"✓":"○"} {s.replace(/^\s*[-*] \[[ xX]\] /,"")}</div>)}</details> : null}
    <div className="turn-numbers">
      <span>{interrupted?"本轮中断，结束时间未知":<>本轮 {Math.floor(seconds/60)} 分 {seconds%60} 秒</>}</span>
      <span>请求预检 {context?.requestOrdinal??0}/{stats.requestCap}</span>
      <span>工具 {current.length}/{stats.toolCap}</span>
      {context && <span>请求体 {Math.ceil(context.serializedBytes/context.maxBytes*100)}%</span>}
      {!!stats.outputLimit && <span title="本次请求可生成的最大 token 数，含思考和工具参数。按实际用量计费。">输出上限 {stats.outputLimit.toLocaleString("en-US")}</span>}
      <span>估算 {symbol}{(stats.used/1e6).toFixed(4)}</span>
      {stats.available!==null && <span>可用 {symbol}{(stats.available/1e6).toFixed(4)}</span>}
    </div>
    {used>=0.85 && <div role="status">剩余额度较低，下一次请求须先预留完整费用。</div>}
    {stats.retried && <div>域名解析或建立连接失败，已在发送前安排一次重试。</div>}
    {chat.execution==="reconcile" && !stats.ended && !!stats.confirmedTools &&
      <div role="status">中断前已记录 {stats.confirmedTools} 个工具结果。后续操作状态待核对，未自动重放。</div>}
    {stats.replannedBatch && <div>单批命令过多，已在执行前丢弃并请求重新规划。</div>}
    {stats.splitPatch && <div>单次修改过大，已请求拆成小步执行。</div>}
    {stats.replannedPatch && <div>补丁存在重复路径、格式错误或原文不匹配，已在执行前丢弃并请求重新生成。</div>}
    {!!agenda?.projectRecall?.related && <div>上次一起改过的 {agenda.projectRecall.related} 个文件仍与记录一致，可优先检查关联影响。</div>}
    {agenda?.projectRecall?.repaired && <div>相关文件曾需要多轮修复，已提示预留复测时间。</div>}
    {!!stats.plan?.projectRecall?.matched?.length && <div>第 {stats.plan.projectRecall.matched.join("、")} 项指定文件与此前已应用版本一致，本轮仍需验证。</div>}
    {!!stats.plan?.projectRecall?.drifted?.length && <div>第 {stats.plan.projectRecall.drifted.join("、")} 项涉及的文件已有其他变更，需核对后再改。</div>}
    {!!agenda?.next?.length && !agenda.revised && <div>建议优先核对第 {agenda.next.join("、")} 项。</div>}
    {!!agenda?.repair?.versions && <div>修改后有 {agenda.repair.versions} 个版本未通过测试。
      {agenda.phase==="repair" && (agenda.repair.improving?"失败项减少，继续修复剩余问题。":agenda.repair.unchanged?"失败项未减少，需重新定位。":"请核对失败原因。")}</div>}
    {stats.recheckedFailure && <div>模型报告成功，但修改后测试仍失败，已在本轮预算内请求纠错 {agenda?.repair?.rechecks || 1} 次。</div>}
    {stats.recheckedOmission && <div>模型报告完成时仍有文件未改，已在本轮预算内请求重新核对一次。</div>}
    {stats.retryTruncation && <div role="status">
      {stats.recoveringOutput === false ? "已从截断处恢复，未执行不完整的操作。" :
        stats.recoveringOutput && !stats.ended ? "单次输出已满，正在从上一步继续。" : "曾遇到输出截断，不完整的操作未执行。"}
      本轮尝试重新生成 {stats.truncationAttempts ?? 1} 次，发出后按用量计费。
    </div>}
    {!!stats.checkedPatches && <div>分区修改中有 {stats.checkedPatches} 个不同版本通过配置命令。视觉效果仍需核对。</div>}
    {stats.autoCompacted && <div>已自动压缩较早的工具记录，保留任务要求和操作结果。完整记录仍在本地。</div>}
    {stats.reducedReads && <div>为节省上下文，已缩短发给模型的旧读取结果或重复的隔离环境说明。本地记录保留原文。</div>}
    {!!totals.length && <div>新增 {totals.filter(k=>k==="add").length} · 修改 {totals.filter(k=>k==="modify").length} · 删除 {totals.filter(k=>k==="delete").length}</div>}
    {stats.ended && chat.mode==="write" && (
      chat.execution==="reconcile" && !chat.reviewId && !totals.length
        ? <div role="status">文件差异尚未确认。隔离副本可能已有改动，请先核对再决定是否放弃。</div>
        : <div>文件差异 {totals.length} 项 · {chat.verification==="passed"?"配置命令通过":"没有通过的最终验证"} · 实际交互和需求待验收</div>
    )}
  </div>;
}
