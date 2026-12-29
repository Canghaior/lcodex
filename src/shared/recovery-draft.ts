import { validTaskText, type Chat } from "./contracts.js";

// This is an unsent user draft, never a resume token or a tool request.
// Rebuild from the local chat in the main process, ignoring renderer content.
export function recoveryDraft(chat:Chat):string|undefined {
  const stats=chat.stats;
  if(!stats || !["reconcile","failed","stopped"].includes(chat.execution) ||
    chat.error==="CHAT_DELETE_INCOMPLETE" || chat.reviewId || chat.changes.some(c=>c.status==="pending" || c.status==="needs-reconcile"))return;
  const offset=stats.messageOffset;
  if(!Number.isSafeInteger(offset) || offset<0 || chat.messages[offset]?.role!=="user")return;
  let start=offset;
  if(stats.plan?.inherited){
    start=chat.messages.findIndex(m=>m.role==="user" && m.id===stats.plan?.messageId);
    if(start<0 || start>=offset)return;
  }
  const goals:string[]=[];
  for(let i=start;i<chat.messages.length;i++){
    const message=chat.messages[i]!;
    if(message.media)return;
    if(message.role!=="user")continue;
    if(!validTaskText(message.text) || /本机测量 · |截图分析结果|从截图提取的视觉参考/.test(message.text) || goals.length>=12)return;
    goals.push(message.text);
  }
  const text=[
    "上次任务中断。请只读核对当前项目，逐项列出有证据的结果、可能遗漏和还不能确认的内容。",
    "不要重放上轮操作、运行测试或修改文件。不要假定旧的隔离改动已应用。",
    "以下仅为此前的用户要求，后续更正优先，不代表本轮授权。",
    JSON.stringify(goals)
  ].join("\n");
  return validTaskText(text)?text:undefined;
}
