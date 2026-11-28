import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { FileText, Plus, Trash2, X } from "lucide-react";
import { TASK_TEMPLATE_TITLE_LIMIT, TASK_TEXT_LIMIT, validTaskText, validTemplateTitle,
  type Command, type Reply, type TaskTemplate as Template, type TaskTemplateLibrary as Library } from "../shared/contracts.js";
type Editor = { templateId?: string; revision: string; title: string; text: string; originalTitle: string; originalText: string };
type NextAction = { type: "close" } | { type: "new"; text: string } | { type: "edit"; templateId: string };

const messages: Record<string, string> = {
  TASK_TEMPLATES_CHANGED: "模板库已变化。编辑内容已保留，请重新读取后再保存。",
  TASK_TEMPLATES_RECONCILE_REQUIRED: "暂时无法确认本机模板库，已有记录和编辑内容已保留。",
  TASK_TEMPLATE_LIBRARY_FULL: "模板数量已达上限。请先删除不再使用的模板。",
  TASK_TEMPLATE_NOT_FOUND: "这个模板已变化或被删除，请重新读取模板库。",
};
const savedEditor = (template: Template, revision: string): Editor => ({ templateId: template.id, revision,
  title: template.title, text: template.text, originalTitle: template.title, originalText: template.text });

export function TaskTemplatesPanel({ request, draft, canAdopt, adopt, close }: {
  request: (command: Command) => Promise<Reply | undefined>;
  draft: string;
  canAdopt: boolean;
  adopt: (text: string) => boolean;
  close: () => void;
}) {
  const [library, setLibrary] = useState<Library | null>(null), [editor, setEditor] = useState<Editor | null>(null);
  const [busy, setBusy] = useState(true), [needsReload, setNeedsReload] = useState(false);
  const [error, setError] = useState<string | null>(null), [notice, setNotice] = useState("");
  const [nextAction, setNextAction] = useState<NextAction | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ template: Template; revision: string } | null>(null);
  const dialog = useRef<HTMLElement>(null), titleInput = useRef<HTMLInputElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null), cancelDelete = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false), pending = useRef(false), operation = useRef(0), restoreFocus = useRef(true);
  const headingId = useId(), titleId = useId(), textId = useId();
  const dirty = !!editor && (editor.title !== editor.originalTitle || editor.text !== editor.originalText);
  const locked = busy || !!nextAction || !!deleteTarget;
  const selected = editor?.templateId ? library?.templates.find(template => template.id === editor.templateId) : undefined;

  useEffect(() => {
    mounted.current = true;
    const previousFocus = document.activeElement;
    dialog.current?.focus();
    return () => {
      mounted.current = false;
      if (restoreFocus.current && previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  useEffect(() => {
    const current = ++operation.current;
    pending.current = true; setBusy(true);
    void request({ type: "list-task-templates" }).then(reply => {
      if (!mounted.current || operation.current !== current) return;
      if (reply?.ok && reply.templateLibrary) { setLibrary(reply.templateLibrary); setError(null); setNeedsReload(false); }
      else { setError(reply && !reply.ok ? messages[reply.code] ?? "读取模板失败，请重试。" : "读取模板失败，请重试。"); setNeedsReload(true); }
    }).catch(() => {
      if (mounted.current && operation.current === current) { setError("读取模板失败，请重试。"); setNeedsReload(true); }
    }).finally(() => {
      if (mounted.current && operation.current === current) { pending.current = false; setBusy(false); }
    });
    return () => { operation.current++; pending.current = false; };
  }, [request]);

  useEffect(() => { if (editor) titleInput.current?.focus(); }, [editor?.templateId, editor !== null]);
  useEffect(() => {
    if (nextAction) { keepEditing.current?.focus(); return; }
    if (deleteTarget && !busy) { cancelDelete.current?.focus(); return; }
    // Disabling/removing a focused form control can move focus to document.body.
    // Keep subsequent Escape and Tab events inside this modal in every phase.
    if (!dialog.current?.contains(document.activeElement)) {
      if (!busy && titleInput.current && !titleInput.current.disabled) titleInput.current.focus();
      else dialog.current?.focus();
    }
  }, [busy, nextAction, deleteTarget]);

  async function perform(command: Command, receive: (next: Library) => void) {
    if (pending.current) return;
    const current = ++operation.current;
    pending.current = true; setBusy(true); setError(null); setNotice("");
    try {
      const reply = await request(command);
      if (!mounted.current || operation.current !== current) return;
      if (reply?.ok && reply.templateLibrary) receive(reply.templateLibrary);
      else {
        const code = reply && !reply.ok ? reply.code : "";
        setError(messages[code] ?? "操作未完成，编辑内容已保留。请重新读取模板库后再试。");
        if (code !== "TASK_TEMPLATE_LIBRARY_FULL") setNeedsReload(true);
        setDeleteTarget(null);
      }
    } catch {
      if (mounted.current && operation.current === current) {
        setError("无法确认这次操作的结果，编辑内容已保留。请重新读取模板库。");
        setNeedsReload(true); setDeleteTarget(null);
      }
    } finally {
      if (mounted.current && operation.current === current) { pending.current = false; setBusy(false); }
    }
  }

  function takeAction(action: NextAction) {
    setNextAction(null); setDeleteTarget(null); setError(null); setNotice("");
    if (action.type === "close") { close(); return; }
    if (!library || needsReload) return;
    if (action.type === "new") setEditor({ revision: library.revision, title: "", text: action.text, originalTitle: "", originalText: "" });
    else {
      const template = library.templates.find(item => item.id === action.templateId);
      if (template) setEditor(savedEditor(template, library.revision));
    }
  }

  function chooseAction(action: NextAction) {
    if (pending.current || deleteTarget) return;
    if (dirty) setNextAction(action); else takeAction(action);
  }

  function refresh() {
    if (nextAction || deleteTarget) return;
    void perform({ type: "list-task-templates" }, next => {
      setLibrary(next); setEditor(null); setNeedsReload(false); setNotice("已重新读取本机模板。");
    });
  }

  function save() {
    if (!editor || !library || needsReload || nextAction || deleteTarget || !validTemplateTitle(editor.title) || !validTaskText(editor.text)) return;
    const previousIds = new Set(library.templates.map(template => template.id));
    void perform({ type: "save-task-template", expectedRevision: editor.revision, title: editor.title, text: editor.text,
      ...(editor.templateId ? { templateId: editor.templateId } : {}) }, next => {
      setLibrary(next); setNeedsReload(false);
      const saved = editor.templateId ? next.templates.find(template => template.id === editor.templateId) : next.templates.find(template => !previousIds.has(template.id));
      setEditor(saved ? savedEditor(saved, next.revision) : null);
      setNotice("模板已保存到本机。");
    });
  }

  function confirmDelete() {
    if (!deleteTarget || needsReload) return;
    const target = deleteTarget;
    void perform({ type: "delete-task-template", expectedRevision: target.revision, templateId: target.template.id }, next => {
      setLibrary(next); setDeleteTarget(null); setNeedsReload(false);
      setEditor(previous => {
        if (!previous || previous.templateId === target.template.id) return null;
        // Deleting another item can free capacity for an unsaved template.
        // This successful CAS changes only that item; keep this editor intact.
        return { ...previous, revision: next.revision };
      });
      setNotice("模板已删除。已经填入的任务说明保持原样。");
    });
  }

  function fillComposer() {
    if (!selected || !canAdopt || locked || needsReload || dirty || pending.current) return;
    if (adopt(selected.text)) { restoreFocus.current = false; close(); }
    else setError("当前输入框或聊天状态已变化。请返回聊天检查后再填入。");
  }

  function keyboard(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation();
      if (pending.current) return;
      if (nextAction) setNextAction(null);
      else if (deleteTarget) setDeleteTarget(null);
      else chooseAction({ type: "close" });
    } else if (event.key === "Tab") {
      const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex='0']") ?? [])
        .filter(element => element.getClientRects().length > 0);
      const first = controls[0], last = controls.at(-1);
      if (!first || !last) { event.preventDefault(); return; }
      if (!controls.includes(document.activeElement as HTMLElement)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  }

  return <div className="task-templates-backdrop">
    <section ref={dialog} className="task-templates-dialog" role="dialog" aria-modal="true" aria-labelledby={headingId} tabIndex={-1} onKeyDown={keyboard}>
      <header className="task-templates-heading"><div><h2 id={headingId}>任务模板</h2><p>保存常用任务说明，填入后由你发送。</p></div>
        <button type="button" className="task-templates-icon" aria-label="关闭任务模板" disabled={busy} onClick={() => chooseAction({ type: "close" })}><X size={18} /></button>
      </header>
      <div className="task-templates-toolbar">
        <button type="button" disabled={!library || locked || needsReload} onClick={() => chooseAction({ type: "new", text: "" })}><Plus size={14} />新建模板</button>
        <button type="button" disabled={!library || locked || needsReload || !validTaskText(draft)} onClick={() => chooseAction({ type: "new", text: draft })}>保存当前输入为模板</button>
        <span>本机{library ? ` · ${library.templates.length} 个模板` : ""}</span>
      </div>
      {error && <div className="task-templates-message task-templates-error" role="alert">{error}</div>}
      {notice && <div className="task-templates-message" role="status">{notice}</div>}
      {(needsReload || !library && !busy) && <div className="task-templates-reload"><button type="button" disabled={locked} onClick={refresh}>{editor ? "放弃编辑并重新读取" : "重新读取模板"}</button></div>}
      {nextAction && <div className="task-templates-confirm" role="group" aria-label="未保存的模板修改"><p>当前模板有未保存修改。</p><div>
        <button ref={keepEditing} type="button" onClick={() => setNextAction(null)}>保留编辑</button><button type="button" onClick={() => takeAction(nextAction)}>放弃修改并继续</button>
      </div></div>}
      {deleteTarget && <div className="task-templates-confirm" role="group" aria-label="删除模板确认"><p>删除“{deleteTarget.template.title}”？已填入输入框的文字会保留。</p><div>
        <button ref={cancelDelete} type="button" disabled={busy} onClick={() => setDeleteTarget(null)}>取消删除</button><button type="button" className="task-templates-danger" disabled={busy} onClick={confirmDelete}>确认删除模板</button>
      </div></div>}
      <div className="task-templates-content">
        <aside className="task-templates-list" aria-label="已保存的任务模板">
          {busy && !library ? <p className="task-templates-empty" role="status">正在读取模板…</p> : library?.templates.length ? <ul>{library.templates.map(template => <li key={template.id}>
            <button type="button" className={`task-templates-item${editor?.templateId === template.id ? " task-templates-selected" : ""}`} aria-label={`编辑模板 ${template.title}`} aria-pressed={editor?.templateId === template.id} disabled={locked || needsReload} onClick={() => chooseAction({ type: "edit", templateId: template.id })}>
              <FileText size={15} /><span><strong>{template.title}</strong><small>{template.text.slice(0, 100)}</small></span>
            </button>
            <button type="button" className="task-templates-icon" aria-label={`删除模板 ${template.title}`} disabled={locked || needsReload || dirty && editor?.templateId === template.id} onClick={() => { if (library) setDeleteTarget({ template, revision: library.revision }); }}><Trash2 size={14} /></button>
          </li>)}</ul> : <p className="task-templates-empty">{library ? "还没有模板。可以新建，或保存当前输入。" : "读取模板后即可管理。"}</p>}
        </aside>
        <div className="task-templates-editor">
          {editor ? <>
            <h3>{editor.templateId ? "编辑模板" : "新建模板"}</h3>
            <label htmlFor={titleId}>模板名称</label><input ref={titleInput} id={titleId} value={editor.title} maxLength={TASK_TEMPLATE_TITLE_LIMIT} disabled={locked} placeholder="例如：先分析问题，再提出修改方案" onChange={event => setEditor(previous => previous ? { ...previous, title: event.target.value } : previous)} />
            <label htmlFor={textId}>任务说明</label><textarea id={textId} value={editor.text} maxLength={TASK_TEXT_LIMIT} disabled={locked} rows={8} placeholder="写下希望重复使用的任务说明…" onChange={event => setEditor(previous => previous ? { ...previous, text: event.target.value } : previous)} />
            <div className="task-templates-count">{editor.text.length} / {TASK_TEXT_LIMIT}</div>
            <div className="task-templates-actions"><button type="button" className="task-templates-primary" disabled={locked || needsReload || !validTemplateTitle(editor.title) || !validTaskText(editor.text)} onClick={save}>{busy ? "正在处理…" : "保存模板"}</button>
              <button type="button" disabled={!selected || !canAdopt || locked || needsReload || dirty} onClick={fillComposer}>填入输入框</button>
            </div>
            <p className="task-templates-hint">{dirty || !selected ? "保存后可以填入输入框。" : !canAdopt ? draft !== "" ? "输入框已有草稿，请先保留或清空。" : "当前聊天暂时不能填入，已有任务状态保持不变。" : "沿用当前项目和任务方式。"}</p>
          </> : <div className="task-templates-placeholder"><FileText size={26} /><h3>把常用任务说明留在手边</h3><p>选择一个模板，或创建你自己的模板。</p></div>}
        </div>
      </div>
    </section>
  </div>;
}
