import React, { useEffect, useState } from "react";
import type { Chat, Command, Reply } from "../shared/contracts.js";
import { recoveryDraft } from "../shared/recovery-draft.js";
import { validRecoveryReport, type RecoveryCode, type RecoveryReport } from "../shared/recovery.js";

const reasons: Record<RecoveryCode, string> = {
  TASK_RECORD_MISSING: "未找到这次任务的准备记录；不能据此认定没有执行。",
  TASK_RECORD_INVALID: "准备记录不完整或无法安全读取。",
  TASK_IDENTITY_MISMATCH: "任务与聊天或项目身份不一致。",
  TASK_PATH_REFUSED: "运行目录、基线归属或每轮记录不一致，已停止继续读取。",
  TASK_MODEL_MISMATCH: "旧记录中的模型与聊天不一致。",
  OUTCOME_MISSING: "缺少本轮完整结束记录，不能确认引擎及子进程已结束。",
  OUTCOME_INVALID: "结束记录损坏、冲突或不完整。",
  IDENTITY_MISSING: "缺少可核对的线程与轮次身份；不会自动重建或重发任务。",
  IDENTITY_MISMATCH: "线程与轮次身份不一致。",
  APPLY_RECORD_INVALID: "应用日志不完整，原项目的写入状态须继续核对。",
  ORIGINAL_APPLICATION_RECORDED: "存在原项目应用记录；不能通过放弃隔离尝试解除保护。",
  REVIEW_REOPEN_REQUIRED: "存在待审阅记录；请通过原有重开审阅入口继续核对。",
  PROCESS_END_UNPROVEN: "没有足够的进程结束证据。",
  LOCK_OWNER_UNVERIFIED: "锁的进程归属尚未确认；PID 存在也可能是复用。",
  HISTORY_UNAVAILABLE: "只读历史核对未通过。缺少历史不代表没有执行。",
  HISTORY_MATCHED: "已核对本轮身份，并读取到引擎保存的终态；原任务状态没有因此改变。",
  NOT_STARTED_RECORDED: "已有零请求、未启动的结束记录；未自动解除其他保护。",
  NOT_STARTED_PROVEN: "完整的新格式准备记录证明本次引擎启动尚未开始；仍需明确放弃才能处理项目锁。",
  EVIDENCE_CHANGED: "核对期间记录发生变化，请保留现状后重新核对。",
};

export function RecoveryPanel({ chat, disabled, request }: { chat: Chat; disabled: boolean; request: (command: Command) => Promise<Reply | undefined> }) {
  const [report, setReport] = useState<RecoveryReport | null>(null), [checking, setChecking] = useState(false);
  useEffect(() => {
    let current = true; setReport(null);
    void request({ type: "read-recovery", chatId: chat.id }).then(reply => {
      if (current && reply?.ok && validRecoveryReport(reply.recovery) && reply.recovery.chatId === chat.id) setReport(reply.recovery);
    });
    return () => { current = false; };
  }, [chat.id, request]);
  return <section className="settings-section" aria-label="任务恢复核对">
    <button className="text-link" disabled={disabled || checking} onClick={async () => {
      setChecking(true);
      try {
        const result = await request({ type: "reconcile-task", chatId: chat.id });
        if (result?.ok && validRecoveryReport(result.recovery) && result.recovery.chatId === chat.id) setReport(result.recovery);
      } finally { setChecking(false); }
    }}>{checking ? "正在只读核对…" : "只读核对任务记录"}</button>
    <p>读取已有任务与恢复依据，保存核对摘要。不会调用模型、重放命令、应用文件或解除锁。</p>
    {recoveryDraft(chat) && <>
      <button className="text-link" disabled={disabled || checking} onClick={()=>void request({type:"prepare-recovery-draft",chatId:chat.id})}>
        生成只读核对草稿
      </button>
      <p>在同一项目和模型的新聊天中带入旧需求，供你核对后发送。不会自动请求模型、复制工具输出或接管旧任务。</p>
    </>}
    {report && <div role="status">
      <p>上次核对：{new Date(report.checkedAt).toLocaleString()}。以下是当时结果，继续操作仍会重新验证。</p>
      <div className="setting-row"><span>进程结束证据</span><span>{({ "recorded-ended": "已有结束记录", "recorded-not-started": "已有未启动记录", "proven-not-started": "已证明本次尚未启动", unknown: "证据不足" })[report.processes]}</span></div>
      <div className="setting-row"><span>当前锁进程观察</span><span>{({ "current-coordinator": "PID 与当前应用相同，归属待核对", "pid-present-unverified": "PID 存在，归属未核实", "pid-absent": "协调器 PID 已不存在", unknown: "无法确认", "not-recorded": "无可检查的进程身份" })[report.activity]}</span></div>
      <div className="setting-row"><span>引擎历史</span><span>{({ "not-checked": "条件不足，尚未检查", unavailable: "无法核对", completed: "已完成", failed: "失败终态", interrupted: "中断终态", "not-started": "未开始轮次" })[report.history]}</span></div>
      <div className="setting-row"><span>文件与审阅</span><span>{({ "never-applied": "未发现原项目应用记录", closed: "应用日志已关闭", "review-pending": "保留待审阅记录", "application-recorded": "存在原项目应用记录", unknown: "无法确认" })[report.files]}</span></div>
      <p>协调器 PID 检查不能证明旧引擎及子进程均已退出。用量与费用仍以原厂商账本为准，本次未调整。</p>
      <ul>{report.codes.map(code => <li key={code}>{reasons[code]}</li>)}</ul>
      <p>{report.nextAction === "reopen-review" ? "可以尝试下方“核对并重开审阅”；仍须通过原有完整校验。" : report.nextAction === "abandon-isolated" ? "可以尝试下方“核对并放弃本次隔离尝试”；原有校验与锁保护继续生效。" : "现有记录与保护继续保留；不会自动继续或清理。"}</p>
    </div>}
  </section>;
}
