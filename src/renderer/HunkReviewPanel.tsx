import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { Command, Reply, ReviewHunkPlan } from "../shared/contracts.js";

type Props = {
  chatId: string; reviewId: string; relative: string;
  request: (command: Command) => Promise<Reply | undefined>;
  applySelected: (planId: string, ids: string[]) => Promise<Reply | undefined>;
  canApply: boolean; close: () => void;
};
type Attempt = { ids: string[]; result: "running" | "applied" | "conflict" | "refused" | "unknown" };
const previewErrors: Record<string, string> = {
  REVIEW_HUNKS_UNAVAILABLE: "此文件不在当前按块审阅的支持范围内，或已达到按块审阅上限。可以返回整文件视图查看。",
  REVIEW_HUNKS_CHANGED: "改动块预览已变化，请返回整文件视图核对当前审阅。",
  REVIEW_UNAVAILABLE: "本次审阅当前不可应用，请返回整文件视图核对状态。",
  REVIEW_PROJECT_CHANGED: "项目身份已变化，不能按当前预览应用改动。已有记录已保留。",
  TASK_ALREADY_RUNNING: "当前有任务或文件应用正在进行，请结束后再查看。",
};

function validPlan(value: ReviewHunkPlan | undefined, reviewId: string, relative: string): value is ReviewHunkPlan {
  return !!value && value.reviewId === reviewId && value.relative === relative && typeof value.planId === "string" &&
    /^[a-f0-9]{64}$/.test(value.planId) && Array.isArray(value.hunks) && value.hunks.length > 0 && value.hunks.length <= 1024 &&
    value.hunks.every(hunk => !!hunk && typeof hunk.id === "string" && hunk.id.length > 0 && hunk.id.length <= 128 &&
      Number.isSafeInteger(hunk.beforeStart) && hunk.beforeStart >= 1 && Number.isSafeInteger(hunk.afterStart) && hunk.afterStart >= 1 &&
      Number.isSafeInteger(hunk.beforeLines) && hunk.beforeLines >= 0 && Number.isSafeInteger(hunk.afterLines) && hunk.afterLines >= 0 &&
      typeof hunk.beforePreview === "string" && typeof hunk.afterPreview === "string") &&
    new Set(value.hunks.map(hunk => hunk.id)).size === value.hunks.length;
}
function lineRange(start: number, count: number): string {
  return count === 0 ? `第 ${start} 行处 · 无内容` : count === 1 ? `第 ${start} 行` : `第 ${start}–${start + count - 1} 行`;
}

// The key resets selection during rendering, before a different file/review can
// reuse handlers or receive the previous preview's late response.
export function HunkReviewPanel(props: Props) {
  return <BoundHunkReviewPanel key={JSON.stringify([props.chatId, props.reviewId, props.relative])} {...props} />;
}

function BoundHunkReviewPanel({ chatId, reviewId, relative, request, applySelected, canApply, close }: Props) {
  const [plan, setPlan] = useState<ReviewHunkPlan | null>(null), [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<string[]>([]), [confirmation, setConfirmation] = useState<string[] | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null), [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLElement>(null), cancel = useRef<HTMLButtonElement>(null), status = useRef<HTMLParagraphElement>(null);
  const alive = useRef(false), tried = useRef(false), sending = useRef(false), confirmed = useRef<string[] | null>(null);
  const titleId = useId(), pending = attempt?.result === "running";
  const selectable = !loading && !!plan && canApply && !attempt && !confirmation;

  useEffect(() => {
    alive.current = true;
    panel.current?.focus();
    let cancelled = false;
    void (async () => {
      try {
        const reply = await request({ type: "preview-review-hunks", chatId, reviewId, relative });
        if (cancelled) return;
        if (reply?.ok && validPlan(reply.hunkPlan, reviewId, relative)) setPlan(reply.hunkPlan);
        else setError(reply && !reply.ok ? previewErrors[reply.code] ?? "无法确认改动块预览，请返回整文件视图核对。" : "无法确认改动块预览，请返回整文件视图核对。");
      } catch {
        if (!cancelled) setError("读取改动块预览失败，请返回整文件视图核对。");
      } finally { if (!cancelled) setLoading(false); }
    })();
    return () => { cancelled = true; alive.current = false; };
    // This keyed instance has one immutable chat/review/file binding. Parent
    // state changes, including completion, must not refetch and erase results.
  }, []);

  useEffect(() => {
    if (confirmation) cancel.current?.focus();
    else if (attempt) { if (pending) panel.current?.focus(); else status.current?.focus(); }
  }, [confirmation, attempt, pending]);

  function toggle(id: string, checked: boolean) {
    if (!selectable || tried.current || confirmed.current || !plan?.hunks.some(hunk => hunk.id === id)) return;
    setSelected(previous => checked ? [...new Set([...previous, id])] : previous.filter(value => value !== id));
  }
  function askConfirmation() {
    if (!selectable || !plan || tried.current || confirmed.current) return;
    const ids = plan.hunks.filter(hunk => selected.includes(hunk.id)).map(hunk => hunk.id);
    if (!ids.length) return;
    confirmed.current = ids; setConfirmation(ids);
  }
  function cancelConfirmation() {
    if (!sending.current) { confirmed.current = null; setConfirmation(null); panel.current?.focus(); }
  }
  async function apply() {
    if (!plan || !canApply || !confirmation || confirmed.current !== confirmation || tried.current || sending.current) return;
    const ids = [...confirmation], planId = plan.planId;
    tried.current = true; sending.current = true; confirmed.current = null;
    setAttempt({ ids, result: "running" }); setConfirmation(null); setError(null);
    try {
      const reply = await applySelected(planId, ids);
      if (!alive.current) return;
      const target = reply?.ok ? reply.state.chats.find(chat => chat.id === chatId && chat.reviewId === reviewId) : undefined;
      const change = target?.changes.find(change => change.relative === relative);
      if (change?.status === "applied" && change.appliedHunks?.selected === ids.length && change.appliedHunks.total === plan.hunks.length) {
        setAttempt({ ids, result: "applied" });
      } else if (change?.status === "conflict" || change?.status === "refused") {
        setAttempt({ ids, result: change.status });
      } else {
        setAttempt({ ids, result: "unknown" });
        const reason = reply && !reply.ok ? previewErrors[reply.code] : undefined;
        setError(reason ?? "尚不能确认这次应用的结果。预览和选择已保留，请返回整文件视图核对记录。");
      }
    } catch {
      if (alive.current) {
        setAttempt({ ids, result: "unknown" });
        setError("尚不能确认这次应用的结果。预览和选择已保留，请返回整文件视图核对记录。");
      }
    } finally { sending.current = false; }
  }
  function leave() { if (!sending.current) close(); }
  function keyboard(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Escape") return;
    event.preventDefault(); event.stopPropagation();
    if (sending.current) return;
    if (confirmation) cancelConfirmation(); else leave();
  }

  const ids = attempt?.ids ?? selected, total = plan?.hunks.length ?? 0, remaining = total - ids.length;
  const resultText = attempt?.result === "running" ? "正在核对原文件并应用所选改动块…" : attempt?.result === "applied"
    ? remaining > 0 ? `已应用 ${ids.length} 个改动块，${remaining} 个未选块未应用。此文件本次审阅已结束。`
      : `已应用全部 ${total} 个改动块。此文件本次审阅已结束。`
    : attempt?.result === "conflict" ? "原文件存在冲突，本次未覆盖。此文件的应用结果已记录。"
    : attempt?.result === "refused" ? "本次改动未应用，操作已被拒绝。已有记录已保留。"
    : attempt?.result === "unknown" ? "本次应用结果待核对，以下仍是原预览和提交的选择。" : "";
  function hunkStatus(id: string): string {
    if (!ids.includes(id)) return attempt?.result === "applied" ? "未应用（未选择）" : "未选择";
    if (attempt?.result === "applied") return "已应用";
    if (attempt?.result === "running") return "正在应用";
    if (attempt?.result === "unknown") return "结果待核对";
    if (attempt) return "未应用";
    return "已选择";
  }

  return <section ref={panel} className="review-hunks-panel" aria-labelledby={titleId} tabIndex={-1} onKeyDown={keyboard}>
    <header className="review-hunks-heading"><h3 id={titleId}>选择改动块</h3><code>{relative}</code></header>
    <div className="review-hunks-body">
      <p className="review-hunks-note">可选择多个改动块，一次应用到此文件。未选块不会自动应用，原始提案保留供查看。</p>
      {loading && <p className="review-hunks-status" role="status">正在读取冻结的改动块预览…</p>}
      {error && <p className="review-hunks-error" role="alert">{error}</p>}
      {resultText && <p ref={status} tabIndex={-1} className={`review-hunks-status${attempt?.result === "applied" ? " review-hunks-success" : ""}`} role="status">{resultText}</p>}
      {plan && !attempt && <p className="review-hunks-status" role="status">{canApply ? `已选 ${selected.length} / ${total} 个改动块` : "当前审阅暂不可应用。预览已保留，请核对任务状态。"}</p>}
      {plan && <ol className="review-hunks-list">{plan.hunks.map((hunk, index) => <li className="review-hunks-item" key={hunk.id}>
        <div className="review-hunks-item-heading"><label><input type="checkbox" aria-label={`选择改动块 ${index + 1}`} checked={ids.includes(hunk.id)} disabled={!selectable} onChange={event => toggle(hunk.id, event.target.checked)} /><strong>改动块 {index + 1}</strong></label><span>{hunkStatus(hunk.id)}</span></div>
        <div className="review-hunks-diff"><section><h4>任务开始时 · {lineRange(hunk.beforeStart, hunk.beforeLines)}</h4><pre>{hunk.beforePreview || (hunk.beforeLines === 0 ? "（无内容）" : "（空内容）")}</pre></section>
          <section><h4>原始提案 · {lineRange(hunk.afterStart, hunk.afterLines)}</h4><pre>{hunk.afterPreview || (hunk.afterLines === 0 ? "（无内容）" : "（空内容）")}</pre></section></div>
      </li>)}</ol>}
      {confirmation && <div className="review-hunks-confirm" role="group" aria-label="确认本文件所选改动"><h4>确认应用所选改动并结束此文件审阅</h4>
        <p>将应用 {confirmation.length} 个改动块。{total > confirmation.length ? `其余 ${total - confirmation.length} 个改动块不写入，只保留为原始提案供查看，不能在此文件本次审阅中追加应用。` : "此次已选中全部改动块。"}</p>
        <p>应用前会再次核对原文件。当前项目尚未重新验证；原任务的验证记录来自隔离副本。</p>
        <div className="review-hunks-actions"><button ref={cancel} type="button" onClick={cancelConfirmation}>返回选择</button><button type="button" className="review-hunks-primary" disabled={!canApply} onClick={() => void apply()}>确认应用所选改动块</button></div>
      </div>}
      {attempt?.result === "applied" && <p className="review-hunks-note">以上仍显示原始提案。当前项目尚未重新验证；原任务的验证记录来自隔离副本。</p>}
    </div>
    <footer className="review-hunks-footer"><button type="button" disabled={pending} onClick={leave}>返回整文件视图</button>
      {!attempt && !confirmation && plan && <button type="button" className="review-hunks-primary" disabled={!selectable || !selected.length} onClick={askConfirmation}>应用所选改动块</button>}
    </footer>
  </section>;
}
