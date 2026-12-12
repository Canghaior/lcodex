import { useEffect, useRef, useState } from "react";
import type { Command, DependencyCheck, DependencyReport, NodeReadiness, ProjectHealthReport, ProjectHealthSource, ProjectReadiness, ProjectWorkspacesReport, Reply, WorkspaceSelectionView } from "../shared/contracts.js";

const manifestLabels: Record<ProjectHealthReport["manifest"], string> = {
  missing: "未发现根 package.json，空目录、静态网页和简单 Python 项目可直接开发", invalid: "根 package.json 无法解析", "single-package": "单包项目", workspace: "多包工作区，可识别并选择子包",
};
const dependencyLabels: Record<ProjectHealthReport["dependencyState"], string> = {
  "not-declared": "清单未声明依赖", missing: "未发现 node_modules 入口", "found-unverified": "已发现 node_modules 入口，依赖完整性待验证", unknown: "依赖状态待验证",
};
const managerLabels: Record<ProjectHealthReport["packageManager"], string> = {
  npm: "npm", pnpm: "pnpm", yarn: "Yarn", bun: "Bun", unknown: "未识别包管理器", conflict: "包管理器声明有冲突",
};
const kindLabels: Record<ProjectHealthReport["projectKind"], string> = { javascript: "JavaScript", typescript: "TypeScript", unknown: "未识别 JS/TS 源码" };
const nodeLabels: Record<NodeReadiness["status"], string> = {
  ready: "Node 可运行", unavailable: "固定 Node 不可用", failed: "Node 运行检查失败", "timed-out": "Node 运行检查超时",
};
const readinessLabels: Record<DependencyReport["status"], string> = {
  checked: "已完成所列直接依赖的版本核对。", "not-declared": "根 package.json 未声明依赖。",
  unsupported: "当前项目的依赖声明或锁文件不在本次核对的支持范围内。", unverified: "依赖核对未完成，安装状态尚未确认。",
};
const dependencyKinds: Record<DependencyCheck["kind"], string> = {
  runtime: "运行依赖", development: "开发依赖", optional: "可选依赖", peer: "Peer 依赖",
};
const dependencyStates: Record<DependencyCheck["state"], string> = {
  "matches-lock": "版本与根锁文件一致", missing: "依赖未安装", "not-installed-optional": "可选依赖未安装",
  "version-mismatch": "已安装版本与根锁文件不一致", "metadata-invalid": "依赖元数据无效", unsupported: "暂不支持核对", unverified: "尚未核对",
};
const workspaceLabels: Record<ProjectWorkspacesReport["status"], string> = {
  available: "已完成工作区子包识别。", "not-workspace": "当前项目未声明工作区，请刷新项目体检。",
  unsupported: "当前工作区声明或包管理器不在识别范围内。", unverified: "工作区子包识别未完成，结果尚未确认。",
};
type Props = {
  projectId: string; request: (command: Command) => Promise<Reply | undefined>; onAdopt: (command: string) => void; disabled: boolean;
};

function displayedVersion(value: string | undefined): string {
  return typeof value === "string" && value.length <= 128 && /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value) ? value : "未确认";
}
function validReadiness(value: ProjectReadiness | undefined, projectId: string): value is ProjectReadiness {
  return !!value && value.projectId === projectId && !!value.node && Object.hasOwn(nodeLabels, value.node.status) &&
    !!value.dependencies && Object.hasOwn(readinessLabels, value.dependencies.status) && Array.isArray(value.dependencies.entries) &&
    value.dependencies.entries.every(entry => !!entry && typeof entry.name === "string" &&
      Object.hasOwn(dependencyKinds, entry.kind) && Object.hasOwn(dependencyStates, entry.state));
}
const isRevision = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function validSelection(value: WorkspaceSelectionView | undefined): value is WorkspaceSelectionView {
  return !!value && isRevision(value.revision) && (value.current === null || !!value.current &&
    typeof value.current.relative === "string" && value.current.relative.length > 0 && typeof value.current.name === "string" && isRevision(value.current.sourceRevision));
}
function validSelectionReply(value: { projectId: string; selection: WorkspaceSelectionView } | undefined, projectId: string): value is { projectId: string; selection: WorkspaceSelectionView } {
  return !!value && value.projectId === projectId && validSelection(value.selection);
}
function validWorkspaces(value: { projectId: string; report: ProjectWorkspacesReport; selection: WorkspaceSelectionView } | undefined, projectId: string): value is { projectId: string; report: ProjectWorkspacesReport; selection: WorkspaceSelectionView } {
  return !!value && value.projectId === projectId && !!value.report && Object.hasOwn(workspaceLabels, value.report.status) &&
    validSelection(value.selection) && Array.isArray(value.report.packages) && value.report.packages.every(item => !!item && typeof item.relative === "string" &&
      typeof item.name === "string" && typeof item.hasTest === "boolean" && typeof item.hasDeclaredDependencies === "boolean");
}
function selectionErrorText(code?: string) {
  if (code === "WORKSPACE_SELECTION_CHANGED") return "已保存的子包选择发生变化。草稿已保留，请重新检查项目或识别子包后核对。";
  if (code === "WORKSPACE_SELECTION_SOURCE_CHANGED") return "项目或子包清单已变化。草稿已保留，请重新识别并选择子包。";
  if (code === "WORKSPACE_SELECTION_RECONCILE_REQUIRED") return "本机子包选择记录需要核对，暂时无法保存或清除。草稿已保留。";
  return "这次子包选择更新未确认。草稿已保留，请重新检查项目或识别子包后核对。";
}

function sourceLabel(source: ProjectHealthSource) {
  const origin = source.field ?? (source.line ? `第 ${source.line} 行` : "");
  return origin ? `${source.relative} · ${origin}` : source.relative;
}

export function ProjectHealthPanel(props: Props) {
  return <BoundProjectHealthPanel key={props.projectId} {...props} />;
}

function BoundProjectHealthPanel({ projectId, request, onAdopt, disabled }: Props) {
  const [report, setReport] = useState<ProjectHealthReport | null>(null);
  const [readiness, setReadiness] = useState<ProjectReadiness | null>(null), [staleReadiness, setStaleReadiness] = useState(false);
  const [workspaces, setWorkspaces] = useState<ProjectWorkspacesReport | null>(null), [workspaceError, setWorkspaceError] = useState(false);
  const [selection, setSelection] = useState<WorkspaceSelectionView | null>(null);
  const [draft, setDraft] = useState<{ relative: string; sourceRevision: string } | null>(null);
  const [selectionError, setSelectionError] = useState<string | null>(null), [selectionNotice, setSelectionNotice] = useState<string | null>(null);
  const [selectionNeedsReload, setSelectionNeedsReload] = useState(false), [confirmClear, setConfirmClear] = useState(false);
  const [activity, setActivity] = useState<"static" | "readiness" | "workspaces" | "save-workspace" | "clear-workspace" | null>(null);
  const [readinessError, setReadinessError] = useState(false);
  const alive = useRef(false), pending = useRef(false), operation = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; operation.current++; }; }, []);
  const availableSource = workspaces?.status === "available" && isRevision(workspaces.sourceRevision) ? workspaces.sourceRevision : null;
  const draftCurrent = !!draft && !!availableSource && draft.sourceRevision === availableSource && !!workspaces?.packages.some(item => item.relative === draft.relative);
  const saved = selection?.current;
  const draftChanged = !!draft && (draft.relative !== saved?.relative || draft.sourceRevision !== saved?.sourceRevision);
  const savedCurrent = !!saved && !!availableSource && saved.sourceRevision === availableSource &&
    !!workspaces?.packages.some(item => item.relative === saved.relative && item.name === saved.name);
  async function inspect(kind: "static" | "readiness" | "workspaces") {
    if (disabled || pending.current || kind === "workspaces" && report?.manifest !== "workspace") return;
    const current = ++operation.current, targetId = projectId;
    pending.current = true; setActivity(kind);
    if (kind !== "workspaces" && readiness) setStaleReadiness(true);
    if (kind === "readiness") setReadinessError(false);
    if (kind !== "readiness") { setWorkspaces(null); setWorkspaceError(false); setSelectionNotice(null); setConfirmClear(false); }
    try {
      const reply = await request({ type: kind === "static" ? "inspect-project" : kind === "readiness" ? "check-project-readiness" : "inspect-project-workspaces", projectId: targetId });
      if (!alive.current || operation.current !== current) return;
      if (kind === "static") {
        const next = reply?.ok && reply.projectHealth?.projectId === targetId ? reply.projectHealth : null;
        setReport(next);
        if (reply?.ok && validSelectionReply(reply.projectWorkspaceSelection, targetId)) {
          setSelection(reply.projectWorkspaceSelection.selection); setSelectionNeedsReload(false); setSelectionError(null);
        } else setSelectionNeedsReload(true);
      } else if (kind === "workspaces") {
        if (reply?.ok && validWorkspaces(reply.projectWorkspaces, targetId)) {
          setWorkspaces(reply.projectWorkspaces.report); setSelection(reply.projectWorkspaces.selection);
          setSelectionNeedsReload(false); setSelectionError(null);
        } else { setWorkspaceError(true); setSelectionNeedsReload(true); }
      } else if (reply?.ok && validReadiness(reply.projectReadiness, targetId)) {
        setReadiness(reply.projectReadiness); setStaleReadiness(false);
      } else setReadinessError(true);
    } catch {
      if (alive.current && operation.current === current) {
        if (kind === "static") { setReport(null); setSelectionNeedsReload(true); }
        else if (kind === "workspaces") { setWorkspaceError(true); setSelectionNeedsReload(true); }
        else setReadinessError(true);
      }
    } finally {
      if (alive.current && operation.current === current) { pending.current = false; setActivity(null); }
    }
  }
  async function saveSelection(clear: boolean) {
    if (disabled || pending.current || !selection || selectionNeedsReload ||
      (clear ? !confirmClear || !selection.current : !draft || !draftCurrent || !draftChanged)) return;
    const current = ++operation.current, targetId = projectId, choice = clear ? null : draft;
    pending.current = true; setActivity(clear ? "clear-workspace" : "save-workspace"); setSelectionError(null); setSelectionNotice(null);
    const failed = (code?: string) => { setSelectionError(selectionErrorText(code)); setSelectionNeedsReload(true); };
    try {
      const reply = await request({ type: "set-project-workspace", projectId: targetId, expectedRevision: selection.revision, selection: choice });
      if (!alive.current || operation.current !== current) return;
      if (reply?.ok && validSelectionReply(reply.projectWorkspaceSelection, targetId)) {
        const next = reply.projectWorkspaceSelection.selection;
        if (choice === null ? next.current !== null : !next.current || next.current.relative !== choice.relative || next.current.sourceRevision !== choice.sourceRevision) { failed(); return; }
        setSelection(next); setSelectionNeedsReload(false); setConfirmClear(false);
        if (clear) setDraft(null);
        setSelectionNotice(clear ? "已清除子包选择。" : "已保存子包选择。");
      } else failed(reply && !reply.ok ? reply.code : undefined);
    } catch { if (alive.current && operation.current === current) failed(); }
    finally { if (alive.current && operation.current === current) { pending.current = false; setActivity(null); } }
  }
  return <section className="project-health" aria-label="项目体检" aria-busy={activity !== null}>
    <button type="button" disabled={disabled || activity !== null} onClick={() => void inspect("static")}>{activity === "static" ? "正在检查…" : report ? "刷新项目体检" : "检查项目"}</button>
    <button type="button" disabled={disabled || activity !== null} onClick={() => void inspect("readiness")}>{activity === "readiness" ? "正在核对…" : "核对依赖和 Node"}</button>
    {report && <div className="project-health-report" title={`检查来源 SHA-256 ${report.sourceRevision}`}>
      <p>{kindLabels[report.projectKind]} · {manifestLabels[report.manifest]} · {managerLabels[report.packageManager]}</p>
      <p>{dependencyLabels[report.dependencyState]}。已检查 {report.files} 个文件，排除 {report.excluded} 项。</p>
      {report.nodeRequirement && <p>Node.js 版本声明 <code>{report.nodeRequirement}</code></p>}
      {!!report.lockfiles.length && <p>锁文件 {report.lockfiles.join("、")}</p>}
      {!!report.documentation.length && <p>项目文档 {report.documentation.map(source => source.relative).join("、")}</p>}
      {report.warnings.includes("document-script-missing") && <p>项目文档提到的部分验证脚本未在根清单中定义。</p>}
      {!!report.suggestions.length && <p>“填入命令”更新下方的编辑框，点保存后生效。</p>}
      <ul className="project-health-suggestions">{report.suggestions.map(suggestion => <li key={suggestion.name}>
        <code>{suggestion.command}</code>
        <button className="text-link small" aria-label={`采用 ${suggestion.command}`} disabled={disabled || activity !== null} onClick={() => onAdopt(suggestion.command)}>填入命令</button>
        <small>{suggestion.sources.map((source, index) => <span key={`${source.relative}/${source.field ?? source.line ?? ""}`} title={`SHA-256 ${source.sha256}`}>{index > 0 && "、"}{sourceLabel(source)}</span>)}</small>
      </li>)}</ul>
      {(report.manifest === "workspace" || selection?.current || draft || selectionNotice) && <section className="project-health-workspaces" aria-label="工作区子包">
        {report.manifest === "workspace" && <button type="button" disabled={disabled || activity !== null} onClick={() => void inspect("workspaces")}>{activity === "workspaces" ? "正在识别…" : "识别工作区子包"}</button>}
        <p className="project-health-scope-note">选择子包后需显式保存。保存不会运行任务；修改模式下可通过“在所选子包中发送”开始任务。</p>
        {selection && <div className="project-health-workspace-saved" role="region" aria-label="已保存子包选择">
          {selection.current ? <><p>已保存子包 <code>{selection.current.name || "未声明包名"}</code> · <code>{selection.current.relative}</code></p>
            <p role="status">{savedCurrent && !selectionNeedsReload ? "已保存选择与本次识别一致。" : "已保存选择需要复查。"}</p>
            {!confirmClear ? <button type="button" disabled={disabled || activity !== null || selectionNeedsReload} onClick={() => { if (!pending.current) { setConfirmClear(true); setSelectionNotice(null); } }}>清除已保存选择</button>
              : <div className="project-health-workspace-clear"><p>清除本机保存的子包选择？</p>
                <button type="button" disabled={disabled || activity !== null || selectionNeedsReload} onClick={() => void saveSelection(true)}>{activity === "clear-workspace" ? "正在清除…" : "确认清除子包选择"}</button>
                <button type="button" disabled={activity !== null} onClick={() => setConfirmClear(false)}>取消清除</button>
              </div>}</> : <p>尚未保存子包选择。</p>}
        </div>}
        {selectionError && <p className="project-health-check-error" role="alert">{selectionError}</p>}
        {selectionNotice && <p role="status">{selectionNotice}</p>}
        {draft && draftChanged && <p className="project-health-workspace-draft" role="status">尚未保存子包选择：<code>{draft.relative}</code>。{!draftCurrent && "请重新识别并选择子包后保存。"}</p>}
        {workspaceError && <p className="project-health-check-error" role="alert">这次工作区子包识别未完成，请重新检查。</p>}
        {workspaces && <div role="region" aria-label="工作区子包识别结果" title={workspaces.sourceRevision && /^[a-f0-9]{64}$/.test(workspaces.sourceRevision) ? `识别来源 SHA-256 ${workspaces.sourceRevision}` : undefined}>
          <p role="status">{workspaces.status === "available" ? workspaces.packages.length ? `已识别 ${workspaces.packages.length} 个工作区子包。` : "未发现符合声明的工作区子包。" : workspaceLabels[workspaces.status]}</p>
          {workspaces.status === "available" && workspaces.packages.length > 0 && <fieldset className="project-health-workspace-choice" disabled={disabled || activity !== null || !availableSource || !selection || selectionNeedsReload}>
            <legend>选择子包（保存后生效）</legend>
            <ul className="project-health-workspace-packages">{workspaces.packages.map(item => <li key={item.relative}>
              <label className="project-health-workspace-name"><input type="radio" name={`workspace-selection-${projectId}`} aria-label={`选择子包 ${item.relative}`}
                checked={!!draft && draft.relative === item.relative && draft.sourceRevision === availableSource} onChange={() => {
                  if (disabled || pending.current || !availableSource || selectionNeedsReload) return;
                  setDraft({ relative: item.relative, sourceRevision: availableSource }); setConfirmClear(false); setSelectionError(null); setSelectionNotice(null);
                }} /><span>包名 <code>{item.name || "未声明包名"}</code></span></label>
              <p>路径 <code>{item.relative}</code></p>
              <p>{item.hasTest ? "已声明 test 脚本" : "未声明 test 脚本"} · {item.hasDeclaredDependencies ? "已声明依赖" : "未声明依赖"}</p>
            </li>)}</ul>
          </fieldset>}
          {workspaces.status === "available" && workspaces.packages.length > 0 && <button type="button" className="project-health-workspace-save" disabled={disabled || activity !== null || !selection || selectionNeedsReload || !draftCurrent || !draftChanged} onClick={() => void saveSelection(false)}>{activity === "save-workspace" ? "正在保存…" : "保存子包选择"}</button>}
        </div>}
      </section>}
    </div>}
    {readinessError && <p className="project-health-check-error" role="alert">这次依赖和 Node 核对未完成。{readiness ? "下方保留上次结果，不能作为本次结论。" : "暂时没有可确认的结果。"}</p>}
    {readiness && <div className="project-health-readiness" role="region" aria-label="依赖和 Node 核对结果">
      {staleReadiness && <p className="project-health-old-result" role="status">上次核对结果{activity === "readiness" ? "（正在重新核对）" : "（本次未更新）"}</p>}
      <section className="project-health-node" aria-label="Node 运行检查"><h4>应用使用的 Node</h4>
        <p>{nodeLabels[readiness.node.status]}{readiness.node.status === "ready" && <> · 实际版本 <code>{displayedVersion(readiness.node.version)}</code></>}</p>
        <p className="project-health-scope-note">单独启动应用固定的 Node 读取版本；不代表符合项目的 Node 版本声明。</p>
      </section>
      <section className="project-health-dependency-check" aria-label="直接依赖核对" title={readiness.dependencies.sourceRevision && /^[a-f0-9]{64}$/.test(readiness.dependencies.sourceRevision) ? `核对来源 SHA-256 ${readiness.dependencies.sourceRevision}` : undefined}>
        <h4>直接依赖与根 npm 锁文件</h4><p>{readinessLabels[readiness.dependencies.status]}</p>
        {readiness.dependencies.entries.length > 0 && <ul className="project-health-dependencies">{readiness.dependencies.entries.map((entry, index) => <li key={`${entry.kind}/${entry.name}/${index}`}>
          <div className="project-health-dependency-name"><code>{entry.name}</code><span>{dependencyKinds[entry.kind]}</span></div>
          <p className={entry.state === "matches-lock" ? "project-health-match" : ["missing", "version-mismatch", "metadata-invalid"].includes(entry.state) ? "project-health-attention" : ""}>{dependencyStates[entry.state]}</p>
          <dl><div><dt>锁定版本</dt><dd><code>{displayedVersion(entry.expectedVersion)}</code></dd></div><div><dt>已安装版本</dt><dd><code>{displayedVersion(entry.installedVersion)}</code></dd></div></dl>
        </li>)}</ul>}
        <p className="project-health-scope-note">只比较直接依赖的版本元数据与根 npm 锁文件，不证明依赖文件完整或项目能够运行。核对不会安装依赖或启动任务。</p>
      </section>
    </div>}
  </section>;
}
