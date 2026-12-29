import React,{useState,useEffect} from "react";
import type { Chat } from "../shared/contracts.js";
import { objectives, phaseNames } from "../shared/task-plan.js";

export function TurnProgress({chat,symbol}:{chat:Chat;symbol:string}) {
  const [now,setNow]=useState(Date.now);
  const stats=chat.stats;
  useEffect(()=>{
    if (!stats || stats.ended) return;
    const timer=setInterval(()=>setNow(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[stats?.started,stats?.ended]);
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
  const used=stats.available===null?0:stats.used/Math.max(1,stats.used+stats.available);
  return <div className="turn-progress" aria-label="本轮进度">
    {agenda && goals.length>0 && Object.hasOwn(phaseNames,agenda.phase) &&
      <details><summary>{agenda.inherited?"沿用上轮要求":"任务拆解"} · {goals.length} 项 · {stats.ended?"最后阶段为":""}{phaseNames[agenda.phase]}</summary>
        <ol>{goals.map((goal,i)=><li key={i}>{goal}</li>)}</ol>
        <div>拆解仅供核对，范围以原始要求和后续更正为准。每项结果仍需验收。</div>
      </details>}
    {tasks?.length ? <details open={!stats.ended}><summary>模型计划 · 以实际验证结果为准</summary>
      {tasks.map((s,i)=><div key={i}>{/\[[xX]\]/.test(s)?"✓":"○"} {s.replace(/^\s*[-*] \[[ xX]\] /,"")}</div>)}</details> : null}
    <div className="turn-numbers">
      <span>本轮 {Math.floor(seconds/60)} 分 {seconds%60} 秒</span>
      <span>请求预检 {context?.requestOrdinal??0}/{stats.requestCap}</span>
      <span>工具 {current.length}/{stats.toolCap}</span>
      {context && <span>请求体 {Math.ceil(context.serializedBytes/context.maxBytes*100)}%</span>}
      <span>估算 {symbol}{(stats.used/1e6).toFixed(4)}</span>
      {stats.available!==null && <span>可用 {symbol}{(stats.available/1e6).toFixed(4)}</span>}
    </div>
    {used>=0.85 && <div role="status">剩余额度较低，下一次请求须先预留完整费用。</div>}
    {stats.retried && <div>临时域名解析失败，已在请求发出前重试一次。</div>}
    {stats.replannedBatch && <div>单批命令过多，已在执行前丢弃并请求重新规划。</div>}
    {stats.replannedPatch && <div>补丁原文与文件不符，已在执行前丢弃并请求重新生成。</div>}
    {stats.retryTruncation && <div role="status">模型输出达到上限，已丢弃未执行的操作。本轮尝试重新生成 {stats.truncationAttempts ?? 1} 次，每次发出后单独计费。</div>}
    {!!stats.checkedPatches && <div>分区修改中有 {stats.checkedPatches} 个不同版本通过配置命令。视觉效果仍需核对。</div>}
    {stats.reducedReads && <div>为节省上下文，已缩短发给模型的旧读取结果或重复的隔离环境说明。本地记录保留原文。</div>}
    {!!totals.length && <div>新增 {totals.filter(k=>k==="add").length} · 修改 {totals.filter(k=>k==="modify").length} · 删除 {totals.filter(k=>k==="delete").length}</div>}
    {stats.ended && chat.mode==="write" && <div>文件差异 {totals.length} 项 · {chat.verification==="passed"?"配置命令通过":"没有通过的最终验证"} · 实际交互和需求待验收</div>}
  </div>;
}
