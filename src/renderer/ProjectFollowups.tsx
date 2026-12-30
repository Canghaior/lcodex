import React from "react";
import type { Chat } from "../shared/contracts.js";
import { outstanding } from "../shared/task-plan.js";

function reason(chat:Chat) {
  if(chat.error==="CHAT_DELETE_INCOMPLETE" || chat.error==="TASK_ISOLATED_ABANDONED")return;
  if(chat.changes.some(c=>c.status==="needs-reconcile"))return "应用待核对";
  if(chat.changes.some(c=>c.status==="pending"))return "待审阅";
  if(chat.execution==="reconcile")return "中断待核对";
  if(chat.execution==="failed" || chat.execution==="stopped")return "任务中断";
  const n=outstanding(chat.stats?.plan);
  if(chat.execution==="ended" && n)return n+" 项待核对";
}

// The inactive chat index contains only local metadata. Opening the original
// chat does not copy text into this one or start a request.
export function ProjectFollowups({active,chats,open}:{active:Chat;chats:Chat[];open:(id:string)=>void}){
  const rows=chats.flatMap((chat,index)=>{
    if(chat.id===active.id || chat.projectId!==active.projectId ||
      (chat.provider??"deepseek")!==(active.provider??"deepseek"))return [];
    const label=reason(chat);
    return label?[{chat,index,label}]:[];
  }).sort((a,b)=>(b.chat.stats?.started??0)-(a.chat.stats?.started??0) || b.index-a.index);
  if(!rows.length)return null;
  return <details className="project-followups" aria-label="项目待办">
    <summary>此项目有 {rows.length} 个聊天待核对</summary>
    <div>{rows.slice(0,8).map(({chat,label})=>
      <button key={chat.id} onClick={()=>open(chat.id)} title={chat.title}>
        <span>{chat.title}</span><small>{label}</small>
      </button>)}</div>
    <small>{rows.length>8?"显示最近 8 个，其余可从侧栏打开。":""}打开原聊天查看，不会自动继续执行。</small>
  </details>;
}
