import { useState } from "react";
import type { Command, ProjectHealthReport, ProjectHealthSource, Reply } from "../shared/contracts.js";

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

function sourceLabel(source: ProjectHealthSource) {
  const origin = source.field ?? (source.line ? `第 ${source.line} 行` : "");
  return origin ? `${source.relative} · ${origin}` : source.relative;
}

export function ProjectHealthPanel({ projectId, request, onAdopt, disabled }: {
  projectId: string; request: (command: Command) => Promise<Reply | undefined>; onAdopt: (command: string) => void; disabled: boolean;
}) {
  const [report, setReport] = useState<ProjectHealthReport | null>(null);
  const [loading, setLoading] = useState(false);
  async function inspect() {
    setLoading(true);
    try {
      const reply = await request({ type: "inspect-project", projectId });
      setReport(reply?.ok && reply.projectHealth?.projectId === projectId ? reply.projectHealth : null);
    } finally { setLoading(false); }
  }
  return <section className="project-health" aria-label="项目体检">
    <button disabled={disabled || loading} onClick={() => void inspect()}>{loading ? "正在检查…" : report ? "刷新项目体检" : "检查项目"}</button>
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
        <button className="text-link small" aria-label={`采用 ${suggestion.command}`} disabled={disabled} onClick={() => onAdopt(suggestion.command)}>填入命令</button>
        <small>{suggestion.sources.map((source, index) => <span key={`${source.relative}/${source.field ?? source.line ?? ""}`} title={`SHA-256 ${source.sha256}`}>{index > 0 && "、"}{sourceLabel(source)}</span>)}</small>
      </li>)}</ul>
    </div>}
  </section>;
}
