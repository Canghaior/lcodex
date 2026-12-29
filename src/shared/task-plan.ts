export const phaseNames = {
  baseline: "复现与基线", inspect: "定位相关实现", edit: "分步修改",
  verify: "验证当前修改", repair: "排查剩余失败", review: "核对需求和差异"
} as const;
export type TaskPhase = keyof typeof phaseNames;
export type PlanView = { messageId: string; inherited: boolean; phase: TaskPhase };

// Keep the complete original message as the authority. Split only explicit
// lists and ordered prose. Never parse code blocks or a screenshot transcript.
export function objectives(text: string): string[] {
  if (typeof text !== "string" || text.length > 3000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]|~~~|\x60\x60\x60|本机测量 · |截图分析结果|从截图提取的视觉参考/.test(text)) return [];
  const lines = text.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const list = /^(?:[-*•] +|\d{1,2}[.、)）](?!\d)\s*|[一二三四五六七八九十]、)/;
  const listed = lines.filter(s => list.test(s));
  let parts: string[];
  if (listed.length >= 2) {
    parts = [];
    for (const line of lines) {
      if (list.test(line)) parts.push(line.replace(list, "").trim());
      else if (parts.length) parts[parts.length - 1] += " " + line;
    }
  } else if (lines.length === 1 && !/[\x60{}<>]/.test(text)) {
    parts = text.trim().split(/(?:；\s*|[，,。;]\s*(?=然后|接着|最后|再(?:次)?(?:修|改|跑|测|检|验|实|加|将|用|做|处|对|补)|then\b|finally\b))/i);
  } else return [];
  return parts.length >= 2 && parts.length <= 12 && parts.every(s => s.length >= 2 && s.length <= 360) ? parts : [];
}
