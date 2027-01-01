import { useEffect, useState } from "react";
import type { AppState, Command, Reply } from "../shared/contracts.js";
import { OPENAI_LONG_CONTEXT_PRICE, providerProfile } from "../shared/providers.js";

import { PROFILE_NAMES, PROFILES, taskHeadroom, type ExecutionProfile } from "../shared/execution.js";

export function BudgetSettings({ state, disabled, request, profileMode }: { profileMode: ExecutionProfile; state: AppState | null; disabled: boolean; request: (command: Command) => Promise<Reply | undefined> }) {
  const [total, setTotal] = useState("10"), [trial, setTrial] = useState("1"), [busy, setBusy] = useState(false);
  const limits = PROFILES[profileMode];
  const budget = state?.budget;
  const headroom = budget?.configured && !budget.amountUncapped && !budget.error && !budget.pending
    ? taskHeadroom(budget.limit, budget.committed) : undefined;
  const profile = providerProfile(state?.provider);
  const long = OPENAI_LONG_CONTEXT_PRICE;
  useEffect(() => { if (budget) { setTotal(String(budget.limit)); setTrial(String(budget.perTask)); } }, [budget?.limit, budget?.perTask, state?.provider]);
  const act = async (command: Command) => { setBusy(true); try { await request({ ...command, provider: profile.provider } as Command); } finally { setBusy(false); } };
  const blocked = disabled || busy;
  return <>
    <div className="settings-section"><h3>{budget?.scope === "personal" ? "使用预算" : "开发验证预算"}</h3><p>{profile.providerLabel} · {profile.currency}</p>
      <div className="setting-row"><span>累计占用 / 上限</span><span>{profile.symbol}{budget?.committed.toFixed(4)} / {budget?.amountUncapped ? "无应用金额上限" : `${profile.symbol}${budget?.limit}`}</span></div>
      {budget?.configured && !budget.amountUncapped && budget.committed >= budget.limit && <p>累计金额上限已用尽，新请求将暂停。</p>}
      {headroom && <p>剩余 {profile.symbol}{(headroom.available/1e6).toFixed(6)}。
        {headroom.missing>0 && <>启动编程任务至少还差 {profile.symbol}{(headroom.missing/1e6).toFixed(6)}。</>}
        实际请求将按上下文和输出上限另行预检。</p>}
      <p>估算消耗 {profile.symbol}{budget?.estimated.toFixed(4)}；已按上限记入的未知用量 {profile.symbol}{budget?.unknown.toFixed(4)}；在途或待核对预留 {profile.symbol}{budget?.pendingCost.toFixed(4)}。实际账单未查询。</p>
      <p>{PROFILE_NAMES[profileMode]}档单任务最多 {budget?.amountUncapped ? "" : `${profile.symbol}${budget?.perTask}、`}{limits.requests} 次模型请求、{limits.tools} 次工具调用、{limits.toolRounds} 轮工具。命令最长 {limits.commandMs / 1000} 秒，任务最长 {limits.durationMs / 60000} 分钟，连续 {limits.consecutiveFailures} 次工具失败停止。触顶保留结果，不自动重试。</p>
      {budget?.scope === "personal" ? <><p>累计占用包含此前消耗，修改金额上限会保留已有账本。</p>
        {budget.amountUncapped ?
          <p>{profile.providerLabel} 按实际用量计费，应用继续记录估算与预留。用量待核对时暂停新请求。</p> :
          <><p>关闭金额上限后，本应用不会按累计或单任务金额停止请求。厂商仍按用量收费。</p>
            <button disabled={blocked} onClick={() => void act({ type: "disable-budget-amount-cap", provider: profile.provider })}>不设应用金额上限</button></>}
        <label className="setting-label" htmlFor="budget-total">累计预算上限（{profile.currency === "USD" ? "美元" : "元"}）</label><input id="budget-total" type="number" min="0.25" max="1000" step="0.01" value={total} onChange={event => setTotal(event.target.value)} />
        <label className="setting-label" htmlFor="budget-trial">单任务上限（{profile.currency === "USD" ? "美元" : "元"}）</label><input id="budget-trial" type="number" min="0.25" max="1000" step="0.01" value={trial} onChange={event => setTrial(event.target.value)} />
        <button disabled={blocked || !Number.isFinite(Number(total)) || Number(trial) < 0.25 || Number(total) < Number(trial)} onClick={() => void act({ type: "configure-budget", totalMicros: Math.round(Number(total) * 1_000_000), trialMicros: Math.round(Number(trial) * 1_000_000) })}>{budget.amountUncapped ? "恢复并保存金额上限" : budget.configured ? "保存预算上限" : "确认并启用预算"}</button></>
        : <p>开发测试继续共用原已授权的累计 ¥30、单次 ¥1，不能在这里增加或重置。</p>}
      {!!budget?.pending && <><p>有 {budget.pending} 笔请求用量未确认，当前禁止新调用。可以将预留 {profile.symbol}{budget.pendingCost.toFixed(4)} 全额计入累计及原任务占用，再手动决定下一步；这不会重试请求，也不表示已核对账单。</p><button disabled={blocked} onClick={() => void act({ type: "account-unknown", revision: budget.revision })}>按预留全额记入未知用量</button></>}
      {budget?.error && <><p>预算暂不可用（{budget.error}）。账本和已有占用保留；仅原持有进程已退出且锁归属可验证时，才允许解除遗留锁。</p><button disabled={blocked} onClick={() => void act({ type: "recover-budget-lock" })}>核对已退出的预算进程</button></>}
    </div>
    <div className="settings-section"><h3>价格参考</h3><p>{profile.label} · {profile.version}。{profile.provider === "openai" ? "按标准档、无缓存写入价格估算" : "按高峰、无缓存价格估算"}：每百万输入 tokens {profile.symbol}{profile.inputMicrosPerToken}，输出 {profile.symbol}{profile.outputMicrosPerToken}。思考也计入输出费用；每次根据请求大小和输出上限预留。{budget?.amountUncapped ? "OpenAI 仍按其实际用量计费。" : "余额不足时停止。实际扣费可能较低。"}</p>
      {profile.provider === "openai" && <p>一次请求的实际输入超过 {long.inputTokenThreshold.toLocaleString("zh-CN")} tokens 时，整次请求按长上下文费率估算，每百万输入 tokens ${long.inputMicrosPerToken}，输出 ${long.outputMicrosPerToken}。可能触及这档价格的请求按较高费率预留。</p>}
      <p>记录日期：{state?.pricing.confirmedOn || "尚未确认"}。{state?.pricing.current ? "今日参考价格已确认。" : "请核对官方价格和对应模型。价格或模型发生变化时，请先停止使用并更新适配。"}</p>
      <button disabled={blocked} onClick={() => void act({ type: "open-pricing" })}>查看 {profile.providerLabel} 官方价格</button>
      {!state?.pricing.current && <button disabled={blocked} onClick={() => void act({ type: "confirm-price" })}>已核对今日价格与上述记录一致</button>}
      <p>每天首次使用时核对；确认不会调用模型或改变预算。云端计费和在途请求不能由本地估算精确控制。</p>
    </div>
  </>;
}
