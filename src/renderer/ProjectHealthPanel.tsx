import { useEffect, useRef, useState } from "react";
import type { Command, DependencyCheck, DependencyReport, NodeReadiness, ProjectHealthReport, ProjectHealthSource, ProjectReadiness, Reply } from "../shared/contracts.js";

const manifestLabels: Record<ProjectHealthReport["manifest"], string> = {
  missing: "未发现根 package.json", invalid: "根 package.json 无法解析", "single-package": "单包项目", workspace: "多包工作区，当前写任务暂不支持",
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
  const [activity, setActivity] = useState<"static" | "readiness" | null>(null);
  const [readinessError, setReadinessError] = useState(false);
  const alive = useRef(false), pending = useRef(false), operation = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; operation.current++; }; }, []);
  async function inspect(kind: "static" | "readiness") {
    if (disabled || pending.current) return;
    const current = ++operation.current, targetId = projectId;
    pending.current = true; setActivity(kind);
    if (readiness) setStaleReadiness(true);
    if (kind === "readiness") setReadinessError(false);
    try {
      const reply = await request({ type: kind === "static" ? "inspect-project" : "check-project-readiness", projectId: targetId });
      if (!alive.current || operation.current !== current) return;
      if (kind === "static") {
        const next = reply?.ok && reply.projectHealth?.projectId === targetId ? reply.projectHealth : null;
        setReport(next);
      } else if (reply?.ok && validReadiness(reply.projectReadiness, targetId)) {
        setReadiness(reply.projectReadiness); setStaleReadiness(false);
      } else setReadinessError(true);
    } catch {
      if (alive.current && operation.current === current) {
        if (kind === "static") setReport(null); else setReadinessError(true);
      }
    } finally {
      if (alive.current && operation.current === current) { pending.current = false; setActivity(null); }
    }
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
