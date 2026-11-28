import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { X } from "lucide-react";
import type { Command, Project, Reply, UndoFile, UndoPreview } from "../shared/contracts.js";
import { REVIEW_CHANGE_LIMIT } from "../shared/project-limits.js";

const actions: Record<UndoFile["action"], string> = {
  "restore-modified": "恢复修改前的内容",
  "remove-created": "删除此次新增的文件",
  "recreate-deleted": "恢复此次删除的文件",
};
const statuses: Record<UndoFile["status"], string> = {
  ready: "可撤回", conflict: "有冲突，保留现状", restored: "已撤回", refused: "未撤回：操作被拒绝", "needs-reconcile": "写入结果待核对",
};
const errors: Record<string, string> = {
  TASK_ALREADY_RUNNING: "当前还有任务或撤回操作进行中，请结束后再查看。",
  PROJECT_NOT_FOUND: "这个项目已不可用，请重新选择项目。",
  PROJECT_UNAVAILABLE: "当前无法安全核对项目文件，已有记录已保留。",
  PROJECT_LOCK_BUSY_RECONCILE_REQUIRED: "项目有活动或待核对记录，请先处理原记录。",
};

function validPreview(value: UndoPreview | undefined, projectId: string): value is UndoPreview {
  return !!value && value.projectId === projectId && ["none", "ready", "finished", "needs-reconcile"].includes(value.status) &&
    Array.isArray(value.files) && value.files.length <= REVIEW_CHANGE_LIMIT &&
    value.files.every(file => !!file && typeof file.relative === "string" && file.relative.length > 0 &&
      Object.hasOwn(actions, file.action) && Object.hasOwn(statuses, file.status)) &&
    new Set(value.files.map(file => file.relative)).size === value.files.length && (value.status !== "none" || value.files.length === 0);
}

export function UndoPanel({ project, request, close }: {
  project: Project; request: (command: Command) => Promise<Reply | undefined>; close: () => void;
}) {
  const [preview, setPreview] = useState<UndoPreview | null>(null), [loading, setLoading] = useState(true);
  const [restoring, setRestoring] = useState(false), [attempted, setAttempted] = useState(false), [resultKnown, setResultKnown] = useState(false);
  const [confirmation, setConfirmation] = useState<{ projectId: string; revision: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dialog = useRef<HTMLElement>(null), cancelButton = useRef<HTMLButtonElement>(null);
  const alive = useRef(false), operation = useRef(0), restorePending = useRef(false), tried = useRef(false), requester = useRef(request);
  requester.current = request;
  const titleId = useId();
  const files = preview?.files ?? [], ready = files.filter(file => file.status === "ready");
  const restored = files.filter(file => file.status === "restored").length;
  const conflicts = files.filter(file => file.status === "conflict").length;
  const unresolved = preview?.status === "needs-reconcile" || files.some(file => file.status === "needs-reconcile");
  const canRestore = preview?.projectId === project.id && preview.status === "ready" && !unresolved && ready.length > 0 &&
    typeof preview.revision === "string" && /^[a-f0-9]{64}$/.test(preview.revision) && !loading && !restoring && !attempted;
  const counts = {
    modified: ready.filter(file => file.action === "restore-modified").length,
    created: ready.filter(file => file.action === "remove-created").length,
    deleted: ready.filter(file => file.action === "recreate-deleted").length,
  };

  useEffect(() => {
    alive.current = true;
    const previousFocus = document.activeElement;
    dialog.current?.focus();
    return () => {
      alive.current = false;
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  useEffect(() => {
    const current = ++operation.current, projectId = project.id;
    tried.current = false; restorePending.current = false;
    setPreview(null); setLoading(true); setRestoring(false); setAttempted(false); setResultKnown(false); setConfirmation(null); setError(null);
    void requester.current({ type: "preview-project-undo", projectId }).then(reply => {
      if (!alive.current || operation.current !== current) return;
      if (reply?.ok && validPreview(reply.undoPreview, projectId)) setPreview(reply.undoPreview);
      else setError(reply && !reply.ok ? errors[reply.code] ?? "无法确认撤回预览，已有记录已保留。" : "无法确认撤回预览，已有记录已保留。");
    }).catch(() => {
      if (alive.current && operation.current === current) setError("读取撤回预览失败，已有记录已保留。");
    }).finally(() => {
      if (alive.current && operation.current === current) setLoading(false);
    });
    return () => { operation.current++; };
    // A new request callback or a result update must not re-preview and erase
    // the original attempt's partial or uncertain results.
  }, [project.id]);

  useEffect(() => {
    if (confirmation && !restoring) cancelButton.current?.focus();
    else if (!dialog.current?.contains(document.activeElement)) dialog.current?.focus();
  }, [confirmation, restoring, loading]);

  function askConfirmation() {
    if (canRestore && preview?.revision && !tried.current) setConfirmation({ projectId: project.id, revision: preview.revision });
  }

  async function restore() {
    if (!confirmation || !canRestore || tried.current || restorePending.current || confirmation.projectId !== project.id || confirmation.revision !== preview?.revision) return;
    const selected = confirmation, current = ++operation.current;
    tried.current = true; restorePending.current = true;
    setAttempted(true); setRestoring(true); setResultKnown(false); setConfirmation(null); setError(null);
    try {
      const reply = await request({ type: "restore-project-undo", projectId: selected.projectId, expectedRevision: selected.revision });
      if (!alive.current || operation.current !== current) return;
      if (reply?.ok && validPreview(reply.undoPreview, selected.projectId) && reply.undoPreview.status !== "none") { setPreview(reply.undoPreview); setResultKnown(true); }
      else setError("尚不能确认这次撤回的完整结果。已有清单和记录已保留，请关闭后重新核对。");
    } catch {
      if (alive.current && operation.current === current) setError("尚不能确认这次撤回的完整结果。已有清单和记录已保留，请关闭后重新核对。");
    } finally {
      if (alive.current && operation.current === current) { restorePending.current = false; setRestoring(false); }
    }
  }

  function dismiss() { if (!restorePending.current) close(); }
  function keyboard(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation();
      if (restorePending.current) return;
      if (confirmation) setConfirmation(null); else dismiss();
    } else if (event.key === "Tab") {
      const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>("button:not([disabled]), [tabindex='0']") ?? []).filter(element => element.getClientRects().length > 0);
      const first = controls[0], last = controls.at(-1);
      if (!first || !last) { event.preventDefault(); return; }
      if (!controls.includes(document.activeElement as HTMLElement)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  }

  let summary = "";
  if (attempted && !resultKnown) summary = "这次撤回的结果尚待核对，清单保留为执行前的预览。";
  else if (preview?.status === "none") summary = "当前没有可撤回的应用记录。";
  else if (unresolved) summary = "存在需要核对的结果，已有记录已保留。";
  else if (preview?.status === "finished" || attempted && resultKnown) summary = files.length > 0 && restored === files.length
    ? `已撤回全部 ${restored} 个文件。` : `已撤回 ${restored} 个文件，其余文件请查看逐项结果。`;
  else if (preview) summary = `可撤回 ${ready.length} 个文件${conflicts ? `，${conflicts} 个文件存在冲突` : ""}。`;
  const rowStatus = (file: UndoFile) => {
    if (attempted && !resultKnown && file.status === "ready") return restoring ? "等待撤回结果" : "本次结果待核对";
    if (file.status === "ready" && (attempted || preview?.status !== "ready")) return "未处理";
    return statuses[file.status];
  };

  return <div className="project-undo-backdrop"><section ref={dialog} className="project-undo-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} onKeyDown={keyboard}>
    <header className="project-undo-heading"><div><h2 id={titleId}>撤回最近一次应用</h2><p>项目：{project.name}</p></div>
      <button type="button" className="project-undo-icon" aria-label="关闭撤回预览" disabled={restoring} onClick={dismiss}><X size={18} /></button>
    </header>
    <div className="project-undo-body">
      <p className="project-undo-intro">按整文件恢复最近一次应用前的内容。此次新增且仍匹配的文件会删除，此次删除的文件会在原路径空闲时恢复。</p>
      {loading && <p className="project-undo-status" role="status">正在核对应用记录和项目文件…</p>}
      {error && <div className="project-undo-error" role="alert">{error}</div>}
      {summary && <p className={`project-undo-status${unresolved ? " project-undo-warning" : ""}`} role="status">{restoring ? "正在逐文件撤回，请等待实际结果。" : summary}</p>}
      {!!files.length && <div className="project-undo-table-wrap"><table className="project-undo-table" aria-label="撤回文件清单"><thead><tr><th scope="col">文件</th><th scope="col">撤回动作</th><th scope="col">状态</th></tr></thead>
        <tbody>{files.map(file => <tr key={file.relative}><th scope="row"><code>{file.relative}</code></th><td>{actions[file.action]}</td><td className={file.status === "needs-reconcile" || file.status === "conflict" || file.status === "refused" ? "project-undo-warning" : ""}>{rowStatus(file)}</td></tr>)}</tbody>
      </table></div>}
      {preview?.status === "ready" && !attempted && <p className="project-undo-note">确认后处理清单中所有可撤回文件。冲突项保留现状，执行前仍会逐项核对文件版本。</p>}
      {(preview?.status === "finished" || attempted && resultKnown) && <p className="project-undo-note">结果按文件分别记录。撤回后的项目尚未重新验证，原任务的验证记录保持为历史结果。</p>}
      {confirmation && <div className="project-undo-confirm" role="group" aria-label="确认整文件撤回"><h3>确认更改原项目文件</h3>
        <ul>{counts.modified > 0 && <li>恢复 {counts.modified} 个已修改文件的原内容。</li>}{counts.created > 0 && <li>删除 {counts.created} 个由此次应用新增的文件。</li>}{counts.deleted > 0 && <li>恢复 {counts.deleted} 个由此次应用删除的文件。</li>}</ul>
        {conflicts > 0 && <p>{conflicts} 个冲突文件保留现状。</p>}
        <p>撤回只处理本清单中的文件；执行结果会逐项显示。</p>
        <div className="project-undo-actions"><button ref={cancelButton} type="button" onClick={() => setConfirmation(null)}>取消撤回</button><button type="button" className="project-undo-primary" disabled={!canRestore} onClick={() => void restore()}>确认撤回</button></div>
      </div>}
    </div>
    <footer className="project-undo-footer"><button type="button" disabled={restoring} onClick={dismiss}>关闭</button>
      {!confirmation && !attempted && preview?.status === "ready" && <button type="button" className="project-undo-primary" disabled={!canRestore} onClick={askConfirmation}>撤回最近一次应用</button>}
    </footer>
  </section></div>;
}
