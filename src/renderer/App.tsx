import { ModelPicker } from "./ModelPicker.js";
import { historicalPro, PROVIDERS, providerProfile, type ProviderId } from "../shared/providers.js";
import { PROFILE_NAMES, PROFILES, type ExecutionProfile } from "../shared/execution.js";
import { ChatTaskLabel, TurnProgress } from "./TurnProgress.js";
import { ProjectFollowups } from "./ProjectFollowups.js";
import { ImagePlus } from "lucide-react";
import { ImageStudio, type StudioTarget } from "./ImageStudio.js";
import { DEEPSEEK_VISION, MEDIA_LABEL, isVision, screenshotDraft } from "../shared/media.js";
import { BudgetSettings } from "./BudgetSettings.js";
import { ProjectHealthPanel } from "./ProjectHealthPanel.js";
import { TaskTemplatesPanel } from "./TaskTemplatesPanel.js";
import { UndoPanel } from "./UndoPanel.js";
import { HunkReviewPanel } from "./HunkReviewPanel.js";
import { RecoveryPanel } from "./RecoveryPanel.js";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, Check, ChevronDown, ChevronRight, Code2, FileCode2, FileDiff, FileText, Folder, FolderOpen, ListChecks, Maximize2, MessageSquare, Minus, PanelLeft, PanelRight, Plus, Search, Settings2, ShieldCheck, Square, SquarePen, Terminal, Trash2, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { TASK_TEXT_LIMIT, type AppState, type Chat, type Command, type FilePreview, type Project, type Reply } from "../shared/contracts.js";
import { PROJECT_ENTRY_LIMIT, REVIEW_CHANGE_LIMIT } from "../shared/project-limits.js";

const executionLabels = { idle: "尚未开始", running: "执行中", waiting: "等待确认", paused: "已暂停", stopping: "正在停止", stopped: "已停止", failed: "失败", reconcile: "需要核对", ended: "已结束" };
const verificationLabels = { passed: "验证通过", failed: "验证失败", unverified: "尚未验证", "not-applicable": "不适用" };
function errorText(code: string) {
  const actionable: Record<string, string> = {
    MEDIA_PNG_INVALID: "图片格式或尺寸不受支持，尝试缩小图片。",
    MEDIA_RESPONSE_INVALID: "返回内容无法作为图片或分析结果显示。",
    MEDIA_RESPONSE_LIMIT: "返回的图片或文字过大。",
    API_SENSITIVE_INPUT_REFUSED: "检测到可能的密钥，已拦截敏感信息。",
    TASK_USER_STOP: "已停止等待。若请求已经发出，用量可能需要核对。",
    BUDGET_ESTIMATE_OVERRUN: "实际用量估算超出预留，已记录并暂停后续请求。",
    MEDIA_UNAVAILABLE: "无法验证保存的图片。",
    MEDIA_PROVIDER_INVALID: "当前聊天不支持这项图片操作。",
    GUARD_TEXT_LIMIT: "单文件超过当前上限（源码 1 MiB，普通依赖 16 MiB）。请选择范围内的项目。",
    GUARD_TOTAL_LIMIT: "项目超过当前总容量上限（源码与资源 16 MiB，普通依赖 64 MiB）。请先选择较小的项目。",
    GUARD_ENTRY_LIMIT: `目录项超过当前上限（源码 ${PROJECT_ENTRY_LIMIT} 项，普通预装依赖 8192 项）。请选择范围内的项目。`,
    REVIEW_CHANGE_LIMIT: `本次改动超过 ${REVIEW_CHANGE_LIMIT} 个文件，未生成可应用的审阅。请把任务拆小后重试。`,
    GUARD_ROOT_MARKER_CHANGED: "无法核对隔离副本的根标记。本次未生成可应用的审阅。",
    GUARD_TYPE_REFUSED: "项目含链接、硬链接或不支持的文件类型。首版只支持普通本地文件。",
    GUARD_PATH_ALIAS_REFUSED: "项目路径含重定向或短名别名，请通过实际本地路径重新选择。",
    REVIEW_DISK_LOW: "工作盘剩余空间不足 5 GiB。请释放空间后重试，已有记录不会自动删除。",
    REVIEW_DEPENDENCY_SENSITIVE_CONTENT: "依赖目录中发现受保护文件，无法安全复制。请检查依赖的本地凭据配置。",
    REVIEW_DEPENDENCY_CHANGED: "任务期间只读依赖发生变化，已保留记录并停止生成可应用改动。",
    PROJECT_OVERLAPS_APP_DATA: "项目目录不能包含应用数据目录，也不能位于其中。请选择独立的项目文件夹。",
    RPC_FRAME_TOO_LARGE: "本地引擎返回的消息过大，项目尚未写入。请核对隔离副本里的文件，无需重发任务。",
    PROJECT_ENTRY_MISSING: "没有可识别的入口。请先应用改动，或使用 index.html、main.py、index.js 或 npm start。",
    PROJECT_RUN_BLOCKED: "请先处理待审阅改动，等待当前任务或程序结束后再运行。",
    PYTHON_RUNTIME_MISMATCH: "本机 Python 版本或标准库与已验证版本不一致，未执行。",
    PROJECT_SCOPE_UNSUPPORTED: "可修改空文件夹、静态网页、轻量 Python 或单包 JS/TS 项目。npm 工作区请先在项目体检中选包，再使用子包发送入口。",
    WORKSPACE_SELECTION_CHANGED: "保存的子包选择已变化。输入内容已保留，请核对当前选择后重新发送。",
    WORKSPACE_SELECTION_SOURCE_CHANGED: "工作区清单或子包目录已变化。请在项目体检中重新核对并保存选择。",
    WORKSPACE_SELECTION_RECONCILE_REQUIRED: "无法确认保存的子包选择。原记录已保留，请先核对本机设置。",
    WORKSPACE_EXECUTION_UNSUPPORTED: "子包任务需要无依赖的 npm 工作区、受支持的固定子包路径，以及所选子包的 test 脚本。请在项目体检中核对。",
    PROJECT_SETTINGS_CHANGED: "保存前验证设置已变化。草稿还在，请重新读取设置后再决定保存内容。",
    PROJECT_SETTINGS_RECONCILE_REQUIRED: "无法确认这个项目的验证设置。已保留原记录，请核对本机配置。",
    PROJECT_LOCK_BUSY_RECONCILE_REQUIRED: "这个项目或重叠的父子目录仍有待处理任务。请先核对原任务，再开始新的修改。",
    TASK_ALREADY_RUNNING: "已有任务或文件应用正在进行，请等待结束或先停止它。",
    TASK_NEW_CHAT_REQUIRED: "这个任务已经结束；当前版本请新建聊天开始下一项任务。",
    TASK_RECONCILE_REQUIRED: "上次执行或审阅尚未核对。已有记录和文件基线保留，操作不会自动重放。",
    RECOVERY_DRAFT_UNAVAILABLE: "原任务已变化或缺少完整的文字需求，无法生成核对草稿。",
    TASK_CONFIG_RECONCILE_REQUIRED: "无法确认任务启动时保存的配置。原任务记录已保留，请先核对。",
    TASK_RECOVERY_UNAVAILABLE: "请先结束活动任务，再核对已有恢复记录；删除中的聊天须先完成原删除流程。",
    RECOVERY_REPORT_INVALID: "核对摘要无法安全读取。原任务记录与保护未改变，请保留数据后重新核对。",
    REVIEW_REOPEN_REQUIRED: "待应用改动已保留。请先核对并重开审阅；这不会调用模型或自动应用文件。",
    REVIEW_RECONCILE_REQUIRED: "无法确认上次写入结果。基线与冻结改动已保留，不会重放或覆盖原文件。",
    REVIEW_CONTENT_CHANGED: "审阅内容或应用记录发生变化，已阻止恢复。请保留记录供核对。",
    REVIEW_PROJECT_CHANGED: "项目路径现在指向另一个目录。请恢复任务开始时的目录，再核对待应用的改动。",
    REVIEW_SCOPE_CHANGED: "任务开始时所选的子包目录已变化。请移回原目录，再核对待应用的改动。",
    CHAT_DELETE_REFUSED: "请先结束任务并处理待审阅改动。存在未决写入时不能删除恢复依据。",
    CHAT_DELETE_INCOMPLETE: "这次删除尚未完成，记录已保留。请再次点击删除聊天以继续清理。",
    CHAT_DELETE_LINK_REFUSED: "本机任务数据中发现链接或路径变化，已停止清理；不会跟随链接删除其他位置。",
    CHAT_COUNT_LIMIT: "已达到 1000 个聊天的保存上限，请删除不再需要的已结束聊天。",
    TASK_ABANDON_RECONCILE_REQUIRED: "还不能确认引擎已安全退出，或者曾向原项目应用改动。记录与项目锁保留，请先核对。",
    TASK_ORIGINAL_WRITE_REQUIRES_RECONCILIATION: "存在原项目应用记录，不能通过放弃隔离尝试解除核对要求。",
    PROJECT_LOCK_OWNER_ACTIVE: "原任务的后台进程仍存在，暂不能解除项目锁。请先核对它已退出。",
    ENGINE_HISTORY_UNAVAILABLE: "引擎历史暂不可读取，不能确认这次操作的结果。项目锁和副本已保留，请勿通过删除记录解除保护。",
    TASK_ISOLATED_ABANDONED: "本次隔离尝试已结束，最后操作结果仍未确认。原项目没有应用本次改动，记录已保留；可以新建聊天。",
    TASK_REVIEW_OR_RECONCILE_REQUIRED: "请先应用或放弃待审阅改动；若状态需要核对，请先完成核对，再继续对话。",
    PROVIDER_CHANGED: "当前聊天的厂商已变化，请重新查看设置后操作。",
    CHAT_MODEL_LOCKED: "这个聊天已固定模型，请新建聊天后选择其他模型。",
    CHAT_MODEL_MISMATCH: "聊天与执行记录的模型不一致，已阻止继续，请保留记录供核对。",
    BUDGET_CURRENCY_MISMATCH: "预算币种与所选厂商不一致，未发送请求。",
    API_HTTP_403: "当前账户无权使用该模型，请检查项目权限和模型访问资格。",
    API_HTTP_404: "未找到指定模型或当前账户无访问权限，请核对模型配置。",
    KEY_MISSING: "请先在设置中保存当前厂商的 API Key。",
    KEY_ENCRYPTION_UNAVAILABLE: "Windows 密钥加密当前不可用。请检查登录环境后重试，不会改用明文保存。",
    MEDIA_ACCESS_EXPIRED: "密钥已过期，请在设置中更新密钥。",
    MEDIA_ACCESS_UNAUTHORIZED: "模型服务未接受当前密钥，请检查设置。",
    MEDIA_ACCESS_DENIED: "无法访问所选模型，请检查账户权限和模型访问资格。",
    MEDIA_ACCESS_UNAVAILABLE: "暂时无法核对模型访问权限，请检查网络或稍后再试。",
    API_HTTP_400: "模型服务拒绝了这次请求（HTTP 400）。请查看已保留的改动，并在设置中核对未知用量。本次请求不会自动重试。",
    API_HTTP_401: "模型服务未接受这个密钥。请检查设置；此次请求用量未知，预留预算已保留。",
    API_HTTP_402: "模型服务商账户余额不足。调高本地预算无法补充账户余额。此次请求不会自动重试，用量未知时保留预留金额。",
    API_HTTP_429: "模型服务暂时限流，请稍后检查。用量未知的预留仍保留，不会自动重试。",
    BUDGET_PENDING_RECONCILIATION: "有未确认用量的请求，预算账本已保留，核对前不会再调用模型。",
    BUDGET_LEDGER_CHANGED: "本地预算账本在使用期间发生变化。已有记录已保留，请核对账本后再发送任务。",
    BUDGET_LOCK_UNVERIFIED: "预算锁不存在或归属无法确认。已有账本保留，不能按零消耗重新开始。",
    BUDGET_LOCK_OWNER_ACTIVE: "持有预算锁的进程仍在运行，请先等待该任务结束。",
    BUDGET_RECONCILIATION_CHANGED: "待核对用量已变化，请重新查看设置后再操作。",
    BUDGET_WRONG_LIMITS: "请填写有效预算。单任务至少 0.25（当前所选币种），累计上限不少于单任务限额。已启用金额上限时，新的累计上限还须覆盖已有占用。",
    BUDGET_TOTAL_LIMIT: "累计剩余预算不足以覆盖下一次请求的保守预留。已有结果保留，请先核对预算。",
    BUDGET_TRIAL_LIMIT: "本次任务剩余预算不足以覆盖下一次请求的保守预留。已有结果保留，不再发送请求。",
    TASK_REQUEST_LIMIT: "本次任务已达到当前档位的模型请求上限。请查看已完成内容和未完成事项。",
    TASK_FINAL_RESPONSE_TOOL_REFUSED: "已到最后一次总结请求，模型仍要求执行工具，操作已拦截。已有结果保留，请查看记录并缩小下一次任务范围。",
    TASK_VERIFICATION_REQUIRED: "最后一个可执行步骤已留给项目验证，模型提出了其他操作，已阻止执行。已有记录保留，验证未完成。",
    TASK_FINAL_ANSWER_INVALID: "模型在最后的答复中输出了工具标记，未将它作为命令执行。请查看实际工具记录；未完成的测试仍未验证。",
    ENGINE_TURN_FAILED: "引擎未能正常结束本轮任务。已有记录已保留，未自动重试。请先核对任务记录和项目改动，再决定是否继续。",
    PROJECT_COMMAND_TOOL_MISSING: "引擎没有提供命令工具，已停止本轮操作。长对话可能触发历史压缩。请点击“新建聊天继续工作”，核对需求后重新发送。",
    PROJECT_COMMAND_CONTRACT_REFUSED: "模型给出的命令参数不符合约定，操作未执行。程序固定项目目录、shell 和输出上限，已有记录保留。",
    API_RESPONSE_INCOMPLETE: "模型响应被截断，本次响应中的操作未执行。已有结果保留，可缩小任务后明确继续。",
    API_RESPONSE_FAILED: "模型服务返回失败状态，本次响应中的操作未执行。已有结果和费用记录已保留。",
    PROJECT_PATCH_DUPLICATE_TARGET: "同一补丁多次操作同一文件，整批均未执行。请将同一文件的改动合为一次更新。",
    TASK_PATCH_START_UNCONFIRMED: "未收到文件修改的启动确认，已停止等待。请核对隔离副本，未自动重试。",
    TASK_COMMAND_LIMIT: "命令超过本次任务的命令时限，已停止新操作并核对相关进程。",
    PROJECT_PATCH_FORMAT_REFUSED: "补丁格式或大小不符合要求，本批操作未执行。请检查已保留的改动。",
    TASK_PATCH_CONTEXT_MISMATCH: "补丁格式有误或原文与对应文件不匹配，已丢弃整批操作。请核对文件内容后再继续。",
    TASK_TOOL_BATCH_TOO_LARGE: "模型一次请求了过多命令，这批操作均未执行。请缩小本轮任务范围。",
    API_INPUT_SIZE_LIMIT: "当前对话超过已验证的上下文上限。请新建聊天并缩小任务范围。",
    COMPACTION_UNAVAILABLE: "本次任务的历史暂不可压缩。请先完成审阅和状态核对。",
    COMPACTION_ALREADY_DONE: "本次历史已有经过核对的压缩分支。",
    COMPACTION_HISTORY_MISMATCH: "无法核对压缩历史。本次操作保留了原始聊天。",
    COMPACTION_OWNER_UNKNOWN: "历史压缩进程尚未确认退出。已保留原始聊天和本次记录，请先核对状态。",
    COMPACTION_TASK_LOCKED: "原任务的请求计数仍有未核对的锁，暂不能再次压缩。",
    TASK_PAUSE_UNAVAILABLE: "当前任务还没有可继续的安全暂停点。",
    TASK_PAUSE_EXPIRED: "原任务已到时限。隔离副本和历史已保留，可以核对状态。",
    TASK_CONTINUATION_RECONCILE_REQUIRED: "任务已保留。请核对暂停记录和隔离副本，再决定如何处理。",
    PRICE_REVIEW_REQUIRED: "请在设置中核对并确认今日参考价格；确认前不会开始计费请求。",
  };
  if (actionable[code]) return actionable[code]!;
  const entries: Record<string, string> = { SHELL_UNAVAILABLE: "未找到已验证的 PowerShell。请在设置中检查执行环境。", GUARD_CAPTURE_REFUSED: "无法安全读取这个项目，请检查项目目录和访问权限。", GUARD_CAPACITY_REFUSED: "项目超过首版容量上限，请选择较小的项目。", GUARD_REPARSE_REFUSED: "项目包含链接或目录重定向，首版暂不支持。", FILE_UNAVAILABLE: "文件已变化或不再存在，请重新选择项目。", FILE_OUTSIDE_SELECTION: "这个文件不在已授权项目的可预览范围内。", ACTION_FAILED: "操作未完成，请重试；已有项目和任务记录已保留。" };
  return entries[code] ?? `操作未完成（${code}），已有内容已保留。`;
}
function IconButton({ label, children, onClick, className = "", disabled = false }: { label: string; children: React.ReactNode; onClick: () => void; className?: string; disabled?: boolean }) {
  return <button type="button" className={`icon-button ${className}`} aria-label={label} title={label} onClick={onClick} disabled={disabled}>{children}</button>;
}
function canComposeIn(state: AppState | null, chat: Chat | undefined): boolean {
  return !!state && !!chat && !historicalPro(chat.provider,chat.model) && state.activeChatId === chat.id && !state.busy && !state.historyCompactionNeedsCheck &&
    ["idle", "ended"].includes(chat.execution) && !chat.changes.some(change => ["pending", "needs-reconcile"].includes(change.status));
}

export function App() {
  const [state, setState] = useState<AppState | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [compacting, setCompacting] = useState<string | null>(null);
  const [settings, setSettings] = useState(false), [sidebar, setSidebar] = useState(true), [workspace, setWorkspace] = useState(true), [tab, setTab] = useState<"files" | "changes" | "output">("files");
  const [templatesOpen, setTemplatesOpen] = useState<{ chatId: string | null } | null>(null);
  const [undoProject, setUndoProject] = useState<Project | null>(null);
  const [hunkTarget, setHunkTarget] = useState<{ chatId: string; reviewId: string; relative: string } | null>(null);
  const [keyInput, setKeyInput] = useState(""), [keyBusy, setKeyBusy] = useState(false), [selectedChange, setSelectedChange] = useState<string | null>(null), [applying, setApplying] = useState(false);
  const [testDraft, setTestDraft] = useState<{ projectId: string; revision: string; command: string } | null>(null);
  const [verificationBusy, setVerificationBusy] = useState(false), [verificationConflict, setVerificationConflict] = useState<string | null>(null);
  const [checkingConnection, setCheckingConnection] = useState(false), [connectionVerified, setConnectionVerified] = useState<ProviderId | null>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null), [deleting, setDeleting] = useState(false);
  const [preview, setPreview] = useState<FilePreview | null>(null), [files, setFiles] = useState<FilePreview[]>([]), [sourceView, setSourceView] = useState(false);
  const [extras, setExtras] = useState<Record<string, string>>({});
  const [profileMode, setProfileMode] = useState<ExecutionProfile>("standard");
  const [drafts, setDrafts] = useState<Record<string, string>>({}), [query, setQuery] = useState(""), [searching, setSearching] = useState(false);
  const [workspaceSending, setWorkspaceSending] = useState<string | null>(null);
  const [studio, setStudio] = useState<StudioTarget | null>(null);
  useEffect(() => setStudio(null), [state?.activeChatId, state?.provider]);
  const [chatWidth, setChatWidth] = useState(45), [dragging, setDragging] = useState(false);
  const center = useRef<HTMLDivElement>(null), composer = useRef<HTMLTextAreaElement>(null), bottom = useRef<HTMLDivElement>(null);
  const profile = providerProfile(state?.provider);
  const chat = state?.chats.find(item => item.id === state.activeChatId);
  const retired = historicalPro(chat?.provider,chat?.model);
  const project = state?.projects.find(item => item.id === chat?.projectId);
  const workspaceSelection = project && state?.workspaceSelection?.projectId === project.id ? state.workspaceSelection.selection : null;
  const verificationDraft = testDraft && testDraft.projectId === project?.id ? testDraft : null;
  const deleteTarget = state?.chats.find(item => item.id === deleteTargetId);
  const draft = drafts[chat?.id ?? "empty"] ?? "";
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const [matches,setMatches]=useState<{files:string[];chats:string[]}>({files:[],chats:[]});
  const [setupReason,setSetupReason]=useState("");
  const [runBusy,setRunBusy]=useState(false);
  const playback=state?.playback;
  const outputPanel = useRef<HTMLDivElement>(null);
  const runFailed = playback && !playback.running && !playback.stopped &&
    (playback.exitCode != null ? playback.exitCode !== 0 : !/\.html?$/i.test(playback.entry));
  useEffect(() => {
    if (workspace && tab === "output" && playback && outputPanel.current) outputPanel.current.scrollTop = 0;
  }, [workspace, tab, playback?.projectId, playback?.entry, playback?.running]);
  const latestState = useRef<AppState | null>(null);
  const sending = useRef(new Set<string>());
  const applyingReview = useRef(false);
  const acceptState = useCallback((next: AppState) => {
    if (!latestState.current || next.revision >= latestState.current.revision) { latestState.current = next; setState(next); }
  }, []);
  const request = useCallback(async (command: Command, showError = true): Promise<Reply | undefined> => {
    try { const reply = await window.lcodex.request(command); if (reply.ok) acceptState(reply.state); else if (showError) setError(errorText(reply.code)); return reply; }
    catch { if (showError) setError("与本地后台的连接中断，请保留窗口并重试。"); }
  }, [acceptState]);
  const requestPanel = useCallback((command: Command) => request(command, false), [request]);
  const requestHealth = useCallback((command: Command) => request(command, command.type === "inspect-project"), [request]);
  useEffect(() => { void request({ type: "snapshot" }); return window.lcodex.subscribe(acceptState); }, [request, acceptState]);
  useEffect(() => { setPreview(null); setFiles([]); }, [project?.id]);
  useEffect(() => {
    if (chat?.stats?.autoApply && chat.changes.some(c => c.status === "applied")) {
      const changed = new Set(chat.changes.filter(c => c.status === "applied").map(c => c.relative));
      setPreview(current => current && changed.has(current.relative) ? null : current);
      setFiles(current => current.filter(file => !changed.has(file.relative)));
    }
  }, [chat?.reviewId, chat?.stats?.autoApply, state?.busy]);
  useEffect(() => { setTestDraft(null); setVerificationConflict(null); }, [project?.id]);
  useEffect(() => { if (!settings) setKeyInput(""); }, [settings]);
  useEffect(() => { if (!state?.runtime.key) setConnectionVerified(null); }, [state?.runtime.key]);
  useEffect(() => { setSelectedChange(null); setHunkTarget(null); }, [chat?.id, chat?.reviewId]);
  useEffect(() => { setKeyInput(""); setConnectionVerified(null); }, [state?.provider]);
  useEffect(() => { bottom.current?.scrollIntoView({ behavior: "smooth" }); }, [chat?.messages.length, chat?.tools.length]);
  useEffect(()=>{
    const id=chat?.id;
    if(!id || Object.hasOwn(drafts,id)) return;
    void window.lcodex.request({type:"read-draft",chatId:id}).then(reply=>{
      if(reply.ok && reply.draft) setDrafts(old=>Object.hasOwn(old,id)?old:{...old,[id]:reply.draft!});
    }).catch(()=>{});
  },[chat?.id]);
  useEffect(()=>{
    const id=chat?.id;
    if(!id || !Object.hasOwn(drafts,id)) return;
    void window.lcodex.request({type:"save-draft",chatId:id,text:draft}).then(reply=>{
      if (!reply.ok && reply.code!=="CHAT_NOT_FOUND") setError("草稿未保存，请检查本机存储。");
    }).catch(()=>setError("草稿未保存，请检查本机存储。"));
  },[chat?.id,draft]);
  useEffect(()=>{
    setMatches({files:[],chats:[]});
    if(!project || !searching || !query.trim())return;
    let live=true;
    const timer=setTimeout(()=>{void window.lcodex.request({type:"search-local",projectId:project.id,text:query.trim()})
      .then(reply=>{if(live && reply.ok && reply.matches)setMatches(reply.matches);}).catch(()=>{});},420);
    return ()=>{live=false;clearTimeout(timer);};
  },[project?.id,query,searching]);
  async function launch() {
    if (!project || runBusy) return;
    setRunBusy(true);
    try {
      const reply=await request(playback?.running ? {type:"stop-project",projectId:playback.projectId}:{type:"run-project",projectId:project.id});
      if(reply?.ok && reply.state.playback) {setWorkspace(true);setTab("output");}
    } finally { setRunBusy(false); }
  }
  function editVerification(command: string) {
    if (!project?.settingsRevision) return;
    setTestDraft({ projectId: project.id, revision: verificationDraft?.revision ?? project.settingsRevision, command });
  }
  async function saveVerification() {
    if (!project?.settingsRevision) return;
    setVerificationBusy(true);
    try {
      const reply = await request({ type: "set-test-command", projectId: project.id, command: verificationDraft?.command ?? project.testCommand ?? "", expectedRevision: verificationDraft?.revision ?? project.settingsRevision });
      if (reply?.ok) setTestDraft(previous => previous === verificationDraft ? null : previous);
      else if (reply?.code === "PROJECT_SETTINGS_CHANGED" || reply?.code === "PROJECT_SETTINGS_RECONCILE_REQUIRED") setVerificationConflict(project.id);
    } finally { setVerificationBusy(false); }
  }
  async function refreshVerification() {
    setVerificationBusy(true);
    try {
      if ((await request({ type: "snapshot" }))?.ok) {
        setTestDraft(previous => previous === verificationDraft ? null : previous);
        setVerificationConflict(null);
      }
    } finally { setVerificationBusy(false); }
  }
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setSettings(false); setSearching(false); }
      if (event.ctrlKey && event.key.toLowerCase() === "b") { event.preventDefault(); setSidebar(value => !value); }
    };
    window.addEventListener("keydown", listener); return () => window.removeEventListener("keydown", listener);
  }, []);
  useEffect(() => {
    if (!dragging) return;
    const move = (event: PointerEvent) => { const rect = center.current?.getBoundingClientRect(); if (rect) setChatWidth(Math.min(70, Math.max(30, (event.clientX - rect.left) / rect.width * 100))); };
    const end = () => setDragging(false);
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", end);
    return () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", end); };
  }, [dragging]);
  async function chooseProject() { setBusy(true); try { await request({ type: "choose-project" }); } finally { setBusy(false); } }
  function startChat(projectId?: string) { if (projectId) void request({ type: "new-chat", projectId }); else void chooseProject(); }
  async function openFile(relative: string) {
    if (!project) return;
    const reply = await request({ type: "open-file", projectId: project.id, relative });
    if (reply?.ok && reply.file && latestState.current?.chats.find(item => item.id === latestState.current?.activeChatId)?.projectId === project.id) { setPreview(reply.file); setFiles(old => [...old.filter(file => file.relative !== relative), reply.file!]); setTab("files"); setWorkspace(true); setSourceView(false); }
  }
  async function send() {
    if (!chat || retired || !draft.trim() || sending.current.has(chat.id)) return;
    if (!state?.runtime.ready) {
      setSetupReason(!state?.runtime.engine || !state.runtime.node || !state.runtime.shell ? "运行组件未就绪，请在设置中检查本地环境。" :
        !state.runtime.key ? "请先保存 "+profile.providerLabel+" 密钥。" : state.budget.pending ? "存在待核对费用，已暂停发送。" :
        !state.pricing.current ? "尚未确认 "+profile.providerLabel+" 今日参考价格，本次未发送。" : "请检查预算和运行环境。");
      return;
    }
    sending.current.add(chat.id);
    try {
      const reply = await request({ type: "send", profile: profileMode, chatId: chat.id, text: draft.trim() });
      if (reply?.ok) setDrafts(old => old[chat.id] === draft ? { ...old, [chat.id]: "" } : old);
    } finally { sending.current.delete(chat.id); }
  }
  async function sendWorkspace() {
    const current = latestState.current, target = current?.chats.find(item => item.id === current.activeChatId);
    if (!chat || !project || !workspaceSelection?.current || !draft.trim() || sending.current.has(chat.id) ||
      target?.id !== chat.id || target.projectId !== project.id || target.mode !== "write" || !canComposeIn(current, target) || !current?.executionAvailable) return;
    const saved = current.workspaceSelection, savedCurrent = saved?.selection.current;
    if (saved?.projectId !== project.id || saved.selection.revision !== workspaceSelection.revision ||
      !savedCurrent || savedCurrent.relative !== workspaceSelection.current.relative || savedCurrent.sourceRevision !== workspaceSelection.current.sourceRevision) {
      setError(errorText("WORKSPACE_SELECTION_CHANGED")); return;
    }
    sending.current.add(chat.id); setWorkspaceSending(chat.id);
    try {
      const reply = await request({ type: "send-workspace", profile: profileMode, chatId: chat.id, text: draft.trim(), expectedSelectionRevision: workspaceSelection.revision }, false);
      if (reply?.ok) setDrafts(old => old[chat.id] === draft ? { ...old, [chat.id]: "" } : old);
      else if (latestState.current?.activeChatId === chat.id && latestState.current.chats.find(item => item.id === chat.id)?.projectId === project.id) {
        setError(reply ? errorText(reply.code) : "与本地后台的连接中断，输入内容已保留，请核对任务状态后重试。");
      }
    } finally { sending.current.delete(chat.id); setWorkspaceSending(previous => previous === chat.id ? null : previous); }
  }
  function adoptTemplate(text: string): boolean {
    const current = latestState.current, target = current?.chats.find(item => item.id === current.activeChatId);
    if (!chat || templatesOpen?.chatId !== chat.id || target?.id !== chat.id || !canComposeIn(current, target) || sending.current.has(chat.id) ||
      draft !== "" || composer.current?.value !== "") return false;
    setDrafts(old => (old[chat.id] ?? "") === "" ? { ...old, [chat.id]: text } : old);
    requestAnimationFrame(() => { if (latestState.current?.activeChatId === chat.id) composer.current?.focus(); });
    return true;
  }
  async function saveKey() {
    setKeyBusy(true);
    try { const reply = await request({ type: "set-key", provider: profile.provider, key: keyInput.trim() }); if (reply?.ok) { setKeyInput(""); setConnectionVerified(null); } }
    finally { setKeyBusy(false); }
  }
  async function checkConnection() {
    setCheckingConnection(true); setConnectionVerified(null);
    try { const reply = await request({ type: "check-connection", provider: profile.provider }); if (reply?.ok && reply.connectionVerified) setConnectionVerified(reply.connectionProvider ?? null); }
    finally { setCheckingConnection(false); }
  }
  async function applyReview(command: Extract<Command, { type: "apply" | "apply-review-hunks" }>) {
    if (applyingReview.current) return;
    applyingReview.current = true; setApplying(true);
    try { return await request(command, command.type === "apply"); }
    finally { applyingReview.current = false; setApplying(false); }
  }
  async function applyChanges(files: string[]) {
    if (!chat?.reviewId || activeHunks) return;
    await applyReview({ type: "apply", chatId: chat.id, reviewId: chat.reviewId, files });
  }
  async function applySelectedHunks(planId: string, hunks: string[]) {
    const current = latestState.current, target = activeHunks;
    const activeChat = current?.chats.find(item => item.id === current.activeChatId);
    if (!target || !activeChat || current?.busy || activeChat.id !== target.chatId || activeChat.reviewId !== target.reviewId ||
      activeChat.execution !== "ended" || !activeChat.changes.some(item => item.relative === target.relative && item.status === "pending")) return;
    return applyReview({ type: "apply-review-hunks", ...target, planId, hunks });
  }
  function markdown(text: string) { return <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{ img: () => null, a: ({ href, children }) => <button className="text-link" onClick={() => { if (href && project?.files.includes(href.replace(/^\.\//, ""))) void openFile(href.replace(/^\.\//, "")); }}>{children}</button> }}>{text}</ReactMarkdown>; }
  const active = chat && ["running", "waiting", "stopping"].includes(chat.execution);
  const change = chat?.changes.find(change => change.relative === selectedChange) ?? chat?.changes[0];
  const pendingChanges = chat?.changes.filter(change => change.status === "pending") ?? [];
  const writeSwitch = <label className="write-switch" title="所有项目共用，下一次修改任务生效。关闭后手动审阅。">
    <input type="checkbox" checked={!!state?.autoApply} disabled={!state || state.busy || busy || applying}
      onChange={e => void request({type: "set-auto-apply", enabled: e.target.checked})} />
    自动写入项目
  </label>;
  const writeResult = chat?.stats?.autoApply;
  const activeHunks = hunkTarget && chat && hunkTarget.chatId === chat.id && hunkTarget.reviewId === chat.reviewId && hunkTarget.relative === change?.relative ? hunkTarget : null;
  const reviewActionsDisabled = applying || !!state?.busy || chat?.execution !== "ended";
  const partialChange = change?.appliedHunks && change.appliedHunks.selected < change.appliedHunks.total;
  const canCompose = canComposeIn(state, chat);
  function openStudio(file?: File) {
    if (!chat || !state || state.busy) return;
    setStudio({ chatId: chat.id, ...(file ? { file } : {}) });
  }
  async function useScreenshot(index: number) {
    if (!chat || !canCompose || sending.current.has(chat.id)) return;
    const message = chat.messages[index], source = chat.messages[index - 1];
    if (message?.media?.mode !== "code" || source?.role !== "user") return;
    const text = screenshotDraft(draft, source.text, message.text, message.media.measurements);
    await adoptScreenshot(text);
  }
  async function adoptScreenshot(text:string, fromComparison=false) {
    if (!chat || !canCompose || sending.current.has(chat.id)) return false;
    if (text.length > TASK_TEXT_LIMIT) { setError("草稿与截图说明合并后超过长度上限，请先精简草稿。"); return false; }
    const reply = await request({ type: "set-mode", chatId: chat.id, mode: "write" });
    if (!reply?.ok || latestState.current?.activeChatId !== chat.id || latestDraft.current !== draft) return false;
    setDrafts(old => (old[chat.id] ?? "") === draft ? { ...old, [chat.id]: text } : old);
    if (fromComparison) setStudio(null);
    composer.current?.focus();
    return true;
  }
  return <div className={`desktop ${dragging ? "resizing" : ""}`}>
    <header className="titlebar"><div className="titlebar-left"><Terminal size={13} /><span>lcodex</span><span className="titlebar-divider">/</span><span>{project?.name ?? "本地编程助手"}</span></div><div className="window-controls">
      <IconButton label="最小化" onClick={() => void request({ type: "window", action: "minimize" })}><Minus size={14} /></IconButton>
      <IconButton label="最大化或还原" onClick={() => void request({ type: "window", action: "maximize" })}><Square size={12} /></IconButton>
      <IconButton label="关闭窗口" className="window-close" onClick={() => void request({ type: "window", action: "close" })}><X size={16} /></IconButton>
    </div></header>
    <div className="app-body">
      <nav className="rail" aria-label="主要导航"><button className="brand-mark" aria-label="聊天" onClick={() => setSidebar(true)}><Terminal size={20} /><i /></button><IconButton label="切换项目侧栏" onClick={() => setSidebar(value => !value)}><PanelLeft size={19} /></IconButton><IconButton label="新聊天" onClick={() => startChat(project?.id)}><SquarePen size={19} /></IconButton><div className="rail-spacer" /><IconButton label="设置" onClick={() => setSettings(true)}><Settings2 size={19} /></IconButton><span className="local-avatar" title="个人 · 本机">L</span></nav>
      {sidebar && <aside className="sidebar"><div className="sidebar-heading"><button className="app-name" onClick={() => setSettings(true)}>lcodex <ChevronDown size={13} /></button><IconButton label="搜索聊天" onClick={() => setSearching(value => !value)}><Search size={16} /></IconButton></div>
        <button className="sidebar-action" onClick={() => startChat(project?.id)}><SquarePen size={16} />新聊天<span>+</span></button>
        {searching && <div className="search-field"><Search size={14} /><input autoFocus aria-label="搜索聊天内容" placeholder="搜索聊天" maxLength={120} value={query} onChange={event => setQuery(event.target.value)} /></div>}
        {searching && !!matches.files.length && <div className="local-results">{matches.files.map(file=><button key={file} onClick={()=>void openFile(file)}>{file}</button>)}</div>}
        <div className="project-heading"><span>项目</span><IconButton label="添加项目" disabled={busy} onClick={() => void chooseProject()}><Plus size={15} /></IconButton></div>
        <div className="project-list">{state?.projects.slice().sort((a,b)=>Number(b.id===project?.id)-Number(a.id===project?.id)).map(item => <div className="project-group" key={item.id}><div className="project-row"><FolderOpen size={15} /><button title={item.path} onClick={() => { const first = state.chats.find(current => current.projectId === item.id); if (first) void request({ type: "select-chat", chatId: first.id }); else startChat(item.id); }}>{item.name}</button><IconButton label={`在 ${item.name} 中新建聊天`} onClick={() => startChat(item.id)}><Plus size={14} /></IconButton></div>{state.chats.filter(current => current.projectId === item.id && (!searching || matches.chats.includes(current.id) || current.title.toLowerCase().includes(query.toLowerCase()))).map(current => <button key={current.id} className={`chat-row ${current.id === chat?.id ? "selected" : ""}`} onClick={() => void request({ type: "select-chat", chatId: current.id })}><span className={`chat-dot ${current.execution}`} /><ChatTaskLabel chat={current} /></button>)}</div>)}
          {state?.projects.length === 0 && <div className="sidebar-empty">添加一个本地项目，<br />开始你的第一段对话。</div>}
        </div><button className="sidebar-footer" onClick={() => setSettings(true)}><ShieldCheck size={14} /><span>本地执行 · {profile.providerLabel}</span></button>
      </aside>}
      <main className="main-panels" ref={center}>
        <section className="chat-panel" style={{ flexBasis: workspace ? `${chatWidth}%` : "100%" }} aria-label="聊天区">
          <div className="panel-header"><Folder size={15} /><span className="panel-title">{chat?.title ?? "新聊天"}</span>{project && <><button className="run-project" disabled={runBusy || !playback?.running && (!!state?.busy || !!pendingChanges.length)} onClick={()=>void launch()}>{playback?.running?"停止运行":"▶ 运行项目"}</button><IconButton label="打开项目文件夹" onClick={()=>void request({type:"show-folder",projectId:project.id})}><FolderOpen size={15}/></IconButton></>}{chat && <IconButton label="删除聊天" disabled={deleting || !(["idle", "ended", "stopped", "failed"].includes(chat.execution) && !chat.changes.some(change => ["pending", "needs-reconcile"].includes(change.status)) || chat.error === "CHAT_DELETE_INCOMPLETE")} onClick={() => setDeleteTargetId(chat.id)}><Trash2 size={15} /></IconButton>}<IconButton label="切换工作区" onClick={() => setWorkspace(value => !value)}><PanelRight size={16} /></IconButton></div>
          <div className="conversation">
            {!chat?.messages.length && <div className="welcome"><div className="welcome-symbol"><Code2 size={31} strokeWidth={1.4} /></div><h1>{project ? `一起构建 ${project.name}` : "从一个本地项目开始"}</h1><p>{project ? "理解代码、修复问题，把一个小想法变成可用的功能。" : "让 DeepSeek 理解你的代码，在本机完成编程任务。"}</p>
              {!project ? <button className="primary-button" onClick={() => void chooseProject()} disabled={busy}><FolderOpen size={16} />{busy ? "正在检查项目…" : "选择项目"}</button> : <div className="suggestions">{[["理解这个项目", "介绍这个项目的结构和主要入口，先不要修改文件。"], ["定位一个问题", "帮我定位这个问题的原因，并说明需要怎样验证："], ["实现一个小功能", "我想在这个项目中增加一个小功能："]].map(([title, text]) => <button key={title} onClick={() => { setDrafts(old => ({ ...old, [chat!.id]: text! })); composer.current?.focus(); }}><MessageSquare size={15} /><span>{title}</span><ChevronRight size={14} /></button>)}</div>}
              {state && project && chat && <ProjectFollowups active={chat} chats={state.chats}
                open={chatId=>void request({type:"select-chat",chatId})}/>}
              {project && <div className="project-caption"><Folder size={13} /><span title={project.path}>{project.path}</span></div>}
            </div>}
            {chat?.messages.map((message, index) => <article className={`message ${message.role}`} key={message.id}>
              {message.role === "assistant" && <div className="message-label">{message.media && !isVision(message.media.mode) ? "GPT-Image-2.6 Flare" :
                message.media && profile.provider === "deepseek" ? DEEPSEEK_VISION.label : retired?"DeepSeek V4 Pro（历史）":profile.label}</div>}
              {message.media ? <><div className="media-text">{message.text}</div>
                {message.media.measurements && <details className="media-measurements">
                  <summary>本机测量 · 尺寸和配色</summary>
                  <div className="media-text">{message.media.measurements}</div>
                </details>}
                <div className="media-links"><span>{MEDIA_LABEL[message.media.mode]} · 估算 {profile.symbol} {(message.media.micros / 1e6).toFixed(6)}</span>
                  {message.media.digest && <button disabled={state?.busy} onClick={() => setStudio({ chatId: chat.id, messageId: message.id })}>查看图片与继续编辑</button>}
                  {message.media.mode === "code" && <button disabled={!canCompose} onClick={() => void useScreenshot(index)}>转为修改任务草稿</button>}
                </div></> : <div className="markdown">{markdown(message.text)}</div>}
            </article>)}
            {state?.liveText && <div className="turn-progress" aria-live="polite"><strong>正在生成 · 尚未确认</strong><div style={{whiteSpace:"pre-wrap"}}>{state.liveText}</div></div>}
            {chat && <TurnProgress chat={chat} symbol={profile.symbol}/>}
            {!!chat?.stats?.toolOffset && <details className="tool-summary"><summary>历史操作 {chat.stats.toolOffset} 项</summary>{chat.tools.slice(0,chat.stats.toolOffset).map(tool=><button key={tool.id} onClick={()=>{setTab("output");setWorkspace(true);}}>{tool.title}</button>)}</details>}
            {chat && chat.tools.length > (chat.stats?.toolOffset??0) && <details className="tool-summary" open={!!active}><summary><Terminal size={14} />{chat.tools.length-(chat.stats?.toolOffset??0)} 项工具操作</summary>{chat.tools.slice(chat.stats?.toolOffset??0).map(tool => <button key={tool.id} onClick={() => { setTab("output"); setWorkspace(true); }}><span className={`tool-dot ${tool.status}`} /><span>{tool.title}</span>{tool.exitCode !== null && <span className="tool-exit">退出 {tool.exitCode}</span>}</button>)}</details>}
            {chat && chat.execution !== "idle" && <div className="task-summary"><span>{executionLabels[chat.execution]}</span><span>{chat.verification === "passed" ? "配置的验证命令通过" : verificationLabels[chat.verification]}</span>{chat.changes.length > 0 && <button className="text-link" onClick={() => { setTab("changes"); setWorkspace(true); }}>{chat.changes.length} 个改动文件</button>}</div>}
            {chat && writeResult === "applied" && <div className="write-receipt" role="status">已自动写入项目 · {chat.changes.length} 个文件</div>}
            {chat && writeResult && writeResult !== "applied" && !state?.busy &&
              (pendingChanges.length > 0 || chat.changes.some(c => c.status === "conflict")) &&
              <div className="inline-error" role="status">
                {{delete:"包含删除文件", checks:"存在未确认已修复的操作或缺少最终验证，改动保留在隔离副本", conflict:"项目内容有变化，已停止自动写入", review:"未完成自动写入"}[writeResult]}。
                {chat.changes.some(c => c.status === "applied") && "部分文件已写入。"}
                <button className="text-link" onClick={() => { setTab("changes"); setWorkspace(true); }}>查看改动</button>
              </div>}
            {chat?.execution==="failed" && !!chat.changes.length && !chat.reviewId && <div className="inline-error">任务未完成，已保留中间改动供查看。文件仍在本机隔离副本中，不会写入原项目，也不能直接应用。</div>}
            {chat?.verificationCommand && <div className="verification-note">验证位置：隔离副本 · 首次验证退出码 {chat.baselineExit ?? "未知"}<code>{chat.verificationCommand}</code></div>}
            {chat?.requestContext && <div className="verification-note" aria-label="最近请求预检">
              第 {chat.requestContext.requestOrdinal} 次请求 · 最近请求预检 · {chat.requestContext.serializedBytes.toLocaleString("zh-CN")} / {chat.requestContext.maxBytes.toLocaleString("zh-CN")} 字节
              {chat.requestContext.estimatedInputTokenUpperBound !== undefined && ` · 保守输入上界 ${chat.requestContext.estimatedInputTokenUpperBound.toLocaleString("zh-CN")} / ${chat.requestContext.maxInputTokens?.toLocaleString("zh-CN")} tokens`}
              {chat.requestContext.blocked && (chat.requestContext.blockedReason === "tokens" ? " · 输入 token 上界超限，未发送" : " · 字节数超限，未发送")}
            </div>}
            {chat && compacting === chat.id && <button className="text-link" onClick={() => void request({ type: "stop", chatId: chat.id })}>取消历史压缩</button>}
            {chat && (state?.taskPause || chat.execution === "paused") && <details className="task-extra" key={chat.id}>
              <summary>追加要求</summary>
              <textarea aria-label="追加要求" maxLength={TASK_TEXT_LIMIT} placeholder="写下补充内容，在安全点暂停后点击继续工作。" value={extras[chat.id] ?? ""}
                onChange={e => setExtras({ ...extras, [chat.id]: e.target.value })}/>
              {chat.execution !== "paused" && <small>补充内容暂存，点击下方暂停，到达安全点后可发送。</small>}
            </details>}
            {chat && state?.taskPause === "available" && active && chat.execution !== "stopping" && <button className="text-link" onClick={() => void request({ type: "pause-at-safe-point", chatId: chat.id })}>在下个安全点暂停</button>}
            {active && state?.taskPause === "requested" && <div className="verification-note">已请求暂停，等待工具完成及下一次模型请求。</div>}
            {chat?.execution === "paused" && <div className="verification-note">原任务计时仍在继续。<button className="text-link" onClick={async () => {
              const result = await request({ type: "continue-work", chatId: chat.id, text: extras[chat.id]?.trim() ?? "" });
              if (result?.ok) setExtras(old => ({ ...old, [chat.id]: "" }));
            }}>{extras[chat.id]?.trim() ? "发送补充并继续工作" : "继续工作"}</button> <button className="text-link" onClick={() => void request({ type: "continue-summary", chatId: chat.id })}>继续生成说明</button> <button className="text-link" onClick={() => void request({ type: "stop", chatId: chat.id })}>停止并保留记录</button></div>}
            {state?.historyCompactionNeedsCheck && <div className="verification-note">{errorText("COMPACTION_OWNER_UNKNOWN")} <button className="text-link" onClick={() => void request({ type: "snapshot" })}>核对压缩进程</button></div>}
            {retired && <div className="verification-note">此聊天使用旧版 Pro。请在当前项目中新建聊天使用 Flash，历史记录将保留。</div>}
            {!retired && chat?.historyCompacted && !state?.historyCompactionNeedsCheck && <div className="verification-note">历史摘要已保存，下一次发送将使用摘要继续。</div>}
            {chat && compacting === null && canCompose && chat.execution === "ended" && !chat.historyCompacted && (chat.historyCompactionDeadline ?? 0) > Date.now() &&
              <button className="text-link" title="使用原任务剩余的一次模型请求与时间，将历史压缩为摘要。原始记录保留。" onClick={async () => {
                setCompacting(chat.id);
                try { await request({ type: "compact-history", chatId: chat.id }); } finally { setCompacting(null); }
              }}>压缩本次历史</button>}
            {chat?.error && <div className="inline-error">{errorText(chat.error)}</div>}
            {chat && ["reconcile", "failed", "stopped"].includes(chat.execution) && chat.error !== "CHAT_DELETE_INCOMPLETE" && <RecoveryPanel key={chat.id} chat={chat} disabled={busy || !!state?.busy} request={request} />}
            {chat?.execution === "reconcile" && (chat.reviewId || chat.error === "RPC_FRAME_TOO_LARGE" && !chat.changes.length) && <button className="text-link" disabled={busy} onClick={async () => { setBusy(true); try { const result = await request({ type: "reopen-review", chatId: chat.id }); if (result?.ok) { setTab("changes"); setWorkspace(true); } } finally { setBusy(false); } }}>{busy ? "正在核对…" : chat.reviewId ? "核对并重开审阅" : "核对并恢复隔离副本到审阅"}</button>}
            {chat?.execution === "reconcile" && !chat.reviewId && !chat.changes.length && chat.error !== "CHAT_DELETE_INCOMPLETE" && <button className="text-link" disabled={busy} onClick={async () => { setBusy(true); try { await request({ type: "abandon-isolated", chatId: chat.id }); } finally { setBusy(false); } }}>{busy ? "正在核对…" : "核对并放弃本次隔离尝试"}</button>}
            {chat && ["stopped", "failed"].includes(chat.execution) && <button className="text-link" onClick={() => startChat(chat.projectId)}>新建聊天继续工作</button>}<div ref={bottom} />
          </div>
          <div className="composer-area"><div className="composer"><textarea onPaste={e => { const file = e.clipboardData.files[0]; if (file) { e.preventDefault(); openStudio(file); } }} ref={composer} aria-label="输入任务" placeholder={retired ? "旧 Pro 聊天仅供查阅，请新建聊天使用 Flash" : !project ? "先选择一个本地项目" : !canCompose ? "请先处理待审阅改动或核对状态" : "描述任务，或询问这个项目…"} disabled={!project || !canCompose} value={draft} maxLength={TASK_TEXT_LIMIT} onChange={event => setDrafts(old => ({ ...old, [chat?.id ?? "empty"]: event.target.value }))} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} rows={3} /><div className="composer-toolbar"><select aria-label="任务方式" value={chat?.mode ?? "read"} disabled={!canCompose} onChange={event => { if (chat) void request({ type: "set-mode", chatId: chat.id, mode: event.target.value as Chat["mode"] }); }}><option value="read">只读分析</option><option value="write">修改并验证</option></select>
            <select aria-label="执行档位" disabled={!canCompose} value={profileMode}
              title={`最多 ${PROFILES[profileMode].requests} 次模型请求，${PROFILES[profileMode].durationMs / 60000} 分钟。费用仍受当前预算约束。`}
              onChange={event => setProfileMode(event.target.value as ExecutionProfile)}>
              {Object.entries(PROFILE_NAMES).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
            </select><IconButton label="图片工作台" disabled={!chat || retired || !!state?.busy} onClick={() => openStudio()}><ImagePlus size={16}/></IconButton><IconButton label="任务模板" onClick={() => setTemplatesOpen({ chatId: chat?.id ?? null })}><ListChecks size={15} /></IconButton><div className="composer-spacer" />
            <ModelPicker key={chat?.id} provider={profile.provider} retired={retired}
              locked={retired || !!chat && (chat.execution !== "idle" || !!chat.messages.length || !!chat.tools.length)}
              busy={!state || state.busy || keyBusy || checkingConnection}
              select={provider => void request({ type: "set-provider", provider })}
              newChat={() => startChat(project?.id)} settings={() => setSettings(true)} />
            {active ? <button className="send-button stop-button" aria-label="停止任务" disabled={chat.execution === "stopping"} onClick={() => void request({ type: "stop", chatId: chat.id })}><Square size={12} fill="currentColor" /></button> : <button className="send-button" aria-label="发送任务" disabled={!state?.executionAvailable || !draft.trim() || !canCompose || workspaceSending === chat?.id} title={state?.runtime.ready ? "发送（Enter）；换行（Shift+Enter）" : "先配置模型与执行环境"} onClick={() => void send()}><ArrowUp size={18} /></button>}</div></div>
            {chat?.mode === "write" && workspaceSelection?.current && <div className="composer-workspace" role="group" aria-label="当前所选子包">
              <div className="composer-workspace-target"><span>所选子包 · {workspaceSelection.current.name}</span><code>{workspaceSelection.current.relative}</code></div>
              <button type="button" disabled={!state?.executionAvailable || !draft.trim() || !canCompose || workspaceSending === chat.id} aria-busy={workspaceSending === chat.id} onClick={() => void sendWorkspace()}>在所选子包中发送</button>
            </div>}
            <div className="composer-caption">{chat?.mode === "write" ? writeSwitch : "只读分析不会修改项目文件"}<span>{active ? executionLabels[chat.execution] : state?.budget.amountUncapped ? "无应用金额上限" : state?.budget.configured ? `单任务最多 ${profile.symbol}${state.budget.perTask}` : "请先设置预算"}</span></div></div>
        </section>
        {workspace && <><div className="splitter" role="separator" aria-label="调整聊天与工作区宽度" aria-orientation="vertical" tabIndex={0} onPointerDown={event => { event.preventDefault(); setDragging(true); }} onKeyDown={event => { if (event.key === "ArrowLeft") setChatWidth(value => Math.max(30, value - 2)); if (event.key === "ArrowRight") setChatWidth(value => Math.min(70, value + 2)); }} /><section className="workspace-panel" aria-label="工作区"><div className="workspace-nav"><div className="workspace-tabs">{([['files', '文件', FileText], ['changes', '改动', FileDiff], ['output', '输出', Terminal]] as const).map(([key, label, Icon]) => <button className={tab === key ? "active" : ""} key={key} onClick={() => setTab(key)}><Icon size={14} />{label}{key === "changes" && !!chat?.changes.length && <small>{chat.changes.length}</small>}</button>)}</div><IconButton label="收起工作区" onClick={() => setWorkspace(false)}><PanelRight size={16} /></IconButton></div>
          {tab === "files" && <><div className="file-tabs">{files.map(file => <div className={`file-tab ${preview?.relative === file.relative ? "active" : ""}`} key={file.relative}><button onClick={() => { setPreview(file); setSourceView(false); }}><FileCode2 size={13} />{file.relative.split("/").at(-1)}</button><IconButton label={`关闭 ${file.relative}`} onClick={() => { const next = files.filter(item => item.relative !== file.relative); setFiles(next); if (preview?.relative === file.relative) setPreview(next.at(-1) ?? null); }}><X size={12} /></IconButton></div>)}</div>
            {preview ? <><div className="file-path"><span>{project?.name} <ChevronRight size={12} /> {preview.relative}</span><button onClick={() => setSourceView(value => !value)}>{sourceView ? "查看预览" : "查看源文本"}</button></div><div className="file-content">{preview.relative.toLowerCase().endsWith(".md") && !sourceView ? <div className="markdown">{markdown(preview.text)}</div> : <pre className="source-view">{preview.text.split("\n").map((line, index) => <div key={index}><span className="line-number">{index + 1}</span><code>{line || " "}</code></div>)}</pre>}</div></> : <div className="file-browser">{project ? <><div className="file-browser-title"><FolderOpen size={16} /><strong>{project.name}</strong><span>{project.files.length} 个文本文件</span></div><div className="file-list">{project.files.map(file => <button key={file} onClick={() => void openFile(file)}><FileText size={15} /><span>{file}</span><ChevronRight size={13} /></button>)}</div><p className="muted-note">{project.excluded > 0 ? `${project.excluded} 个敏感或内部路径已排除。` : "文件预览来自你选择的项目。"}</p></> : <div className="workspace-empty"><FileCode2 size={29} strokeWidth={1.2} /><h2>文件与修改，在这里查看</h2><p>选择项目后预览文件。任务完成后，<br />在这里审阅差异与验证结果。</p></div>}</div>}</>}
          {tab === "changes" && (change ? <div className="review-panel">
            <div className="review-toolbar"><div><strong>{pendingChanges.length} 个待应用文件</strong><span>相对于本次任务开始时的内容</span></div><button className="primary-button" disabled={!pendingChanges.length || reviewActionsDisabled || !!activeHunks} onClick={() => void applyChanges(pendingChanges.map(item => item.relative))}>{applying ? "正在核对并应用…" : "应用全部"}</button></div>
            <div className="change-list">{chat?.changes.map(item => <button key={item.relative} className={change.relative === item.relative ? "active" : ""} onClick={() => { setSelectedChange(item.relative); setHunkTarget(null); }}><FileDiff size={14} /><span>{item.relative}</span><small>{item.appliedHunks && item.appliedHunks.selected < item.appliedHunks.total ? "部分已应用" : ({ pending: "待应用", applied: "已应用", conflict: "冲突 · 未覆盖", refused: "未应用", "needs-reconcile": "需要核对" })[item.status]}</small></button>)}</div>
            <div className="diff-heading"><span>{change.relative}</span>{change.status === "pending" && !activeHunks && <div className="review-hunks-entry">
              {change.kind === "modify" && chat?.reviewId && <button className="text-link" disabled={reviewActionsDisabled} onClick={() => { if (chat.reviewId) setHunkTarget({ chatId: chat.id, reviewId: chat.reviewId, relative: change.relative }); }}>选择改动块</button>}
              <button className="text-link" disabled={reviewActionsDisabled} onClick={() => void applyChanges([change.relative])}>应用此文件</button>
            </div>}</div>
            {activeHunks ? <HunkReviewPanel key={`${activeHunks.chatId}/${activeHunks.reviewId}/${activeHunks.relative}`} {...activeHunks}
              request={requestPanel} applySelected={applySelectedHunks} canApply={!reviewActionsDisabled && change.status === "pending"} close={() => setHunkTarget(null)} /> :
              <div className="diff-columns"><section><header>任务开始时</header><pre>{change.before || "（文件不存在或为空）"}</pre></section><section>
                <header>{partialChange ? "原始提案（含未应用改动）" : change.status === "applied" ? "已应用版本" : change.status === "refused" ? "未应用的隔离版本" : "待应用版本"}</header><pre>{change.after || "（删除文件或空内容）"}</pre>
              </section></div>}
            <div className="review-footer"><span>{partialChange && change.appliedHunks ? `已应用 ${change.appliedHunks.selected}/${change.appliedHunks.total} 个改动块 · 组合尚未验证` : "应用前再次检查原文件。冲突时保留双方内容。"}</span>{pendingChanges.length > 0 && <button disabled={reviewActionsDisabled || !!activeHunks} onClick={() => { if (chat?.reviewId) void request({ type: "discard", chatId: chat.id, reviewId: chat.reviewId }); }}>放弃未应用改动</button>}</div>
          </div> : <div className="workspace-empty"><FileDiff size={29} strokeWidth={1.2} />{chat?.execution === "reconcile" ? <><h2>隔离副本尚待核对</h2><p>当前无法确认文件差异。请返回聊天核对任务，保留隔离副本。</p></> : <><h2>还没有待应用的改动</h2><p>修改在隔离副本中完成。<br />{state?.autoApply ? "正常结束后自动写入，遇到风险时请审阅。" : "审阅并应用后写入项目。"}</p></>}</div>)}
          {tab === "output" && <div className="output-content" ref={outputPanel}>
            {playback && <details key={playback.running ? "running" : "result"} open>
              <summary aria-live="polite">{playback.entry} · {playback.running ? "运行中" : playback.stopped ? "已停止" :
                runFailed ? (playback.exitCode == null ? "运行未确认" : "运行失败，退出码 " + playback.exitCode) :
                playback.exitCode === 0 ? "退出 0" : "运行结果"}</summary>
              <pre>{playback.output || "没有输出"}</pre>
            </details>}
            {chat?.tools.length ? chat.tools.map(tool => <details key={tool.id} open={!playback}><summary><Terminal size={14} />{tool.title}<span>{tool.exitCode === null ? "未确认退出" : `退出 ${tool.exitCode}`}</span></summary><pre>{tool.output || "没有输出"}</pre></details>) : playback ? null : <div className="workspace-empty"><Terminal size={29} strokeWidth={1.2} /><h2>等待执行记录</h2><p>命令、输出和实际退出码会显示在这里。</p></div>}
          </div>}
        </section></>}
      </main>
    </div>
    {state && studio && chat?.id === studio.chatId && <ImageStudio target={studio} state={state}
      adoptDifference={text=>adoptScreenshot([draft.trim(),text].filter(Boolean).join("\n\n"),true)}
      close={() => setStudio(null)} setup={() => { setStudio(null); setSettings(true); }} request={requestPanel} errorText={errorText}/>}
    {templatesOpen && <TaskTemplatesPanel request={requestPanel} draft={drafts[templatesOpen.chatId ?? "empty"] ?? ""}
      canAdopt={canCompose && !!chat && templatesOpen.chatId === chat.id && draft === "" && !sending.current.has(chat.id)}
      adopt={adoptTemplate} close={() => setTemplatesOpen(null)} />}
    {undoProject && <UndoPanel project={undoProject} request={requestPanel} close={() => setUndoProject(null)} />}
    {setupReason && <div className="toast" role="alert"><span>{setupReason}</span><button className="text-link" onClick={()=>{setSettings(true);setSetupReason("");requestAnimationFrame(()=>document.getElementById(state?.runtime.key?"budget-anchor":"api-key")?.scrollIntoView({block:"center"}));}}>{setupReason.includes("价格")?"前往价格确认":"前往设置"}</button><IconButton label="关闭启动提示" onClick={()=>setSetupReason("")}><X size={15}/></IconButton></div>}
    {error && <div className="toast" role="alert"><span>{error}</span><IconButton label="关闭提示" onClick={() => setError(null)}><X size={15} /></IconButton></div>}
    {deleteTarget && <div className="modal-backdrop"><section className="settings-dialog" role="dialog" aria-modal="true" aria-label="删除聊天"><div className="settings-heading"><h2>删除这个聊天？</h2><IconButton label="取消删除" disabled={deleting} onClick={() => setDeleteTargetId(null)}><X size={18} /></IconButton></div><div className="settings-section"><p>将删除“{deleteTarget.title}”的聊天、工具记录和已结束任务的本机副本。原项目文件、模型密钥和预算记录会保留。</p><p>删除后不能在应用内恢复这些聊天记录。</p><button className="primary-button" disabled={deleting} onClick={async () => { const targetId = deleteTarget.id; setDeleting(true); try { const result = await request({ type: "delete-chat", chatId: targetId }); if (result?.ok) { setDeleteTargetId(null); setDrafts(old => { const next = { ...old }; delete next[targetId]; return next; }); } } finally { setDeleting(false); } }}>{deleting ? "正在删除…" : "删除聊天和副本"}</button></div></section></div>}
    {settings && <div className="modal-backdrop" onClick={() => setSettings(false)}><section className="settings-dialog" role="dialog" aria-modal="true" aria-label="设置" onClick={event => event.stopPropagation()}><div className="settings-heading"><h2>设置</h2><IconButton label="关闭设置" onClick={() => setSettings(false)}><X size={18} /></IconButton></div><div className="settings-section"><h3>模型与密钥</h3><label className="setting-label" htmlFor="provider">当前聊天模型</label><select id="provider" value={profile.provider} disabled={retired || !!state?.busy || keyBusy || checkingConnection || !!chat && (chat.execution !== "idle" || chat.messages.length > 0 || chat.tools.length > 0)} onChange={event => void request({ type: "set-provider", provider: event.target.value as ProviderId })}>{PROVIDERS.map(provider => <option key={provider} value={provider}>{providerProfile(provider).label}</option>)}</select><p>新聊天可选择模型，发送后固定使用该厂商。两家的密钥与预算分别保存。</p>{chat && chat.execution !== "idle" && project && <button disabled={!!state?.busy} onClick={() => startChat(project.id)}>新建聊天选择其他模型</button>}<div className="setting-row"><span>{profile.label} · {profile.provider==="deepseek"?"自动思考":"思考"}</span><span className="subtle-badge">{state?.runtime.key ? "密钥已加密保存" : "尚未配置密钥"}</span></div><label className="setting-label" htmlFor="api-key">{profile.providerLabel} API Key</label><div className="key-field"><input id="api-key" type="password" autoComplete="off" spellCheck={false} placeholder={state?.runtime.key ? "输入新密钥以替换" : "输入 API Key"} value={keyInput} onChange={event => setKeyInput(event.target.value)} /><button disabled={keyBusy || !keyInput.trim() || !!state?.busy} onClick={() => void saveKey()}>{keyBusy ? "保存中…" : "保存密钥"}</button></div>{state?.runtime.key && <button className="text-link small" disabled={!!state?.busy} onClick={() => void request({ type: "delete-key", provider: profile.provider })}>删除本机密钥</button>}<div className="connection-check"><button disabled={!state?.runtime.key || checkingConnection || !!state?.busy} onClick={() => void checkConnection()}>{checkingConnection ? "正在验证连接…" : "验证模型连接"}</button><span>{connectionVerified === profile.provider ? "模型接口已响应" : "将发起一次计费请求，计入现有预算"}</span></div><p>密钥由 Windows 加密保存，保存后不回传。任务中选择的代码与工具输出会发送至 {profile.providerLabel} 官方 API；项目文件和命令在本机处理。</p></div>
      {project && <div className="settings-section">
        <h3>项目验证 · {project.name}</h3>
        <ProjectHealthPanel projectId={project.id} request={requestHealth} onAdopt={editVerification} disabled={!!state?.busy || verificationBusy} />
        <label className="setting-label" htmlFor="test-command">验证命令（可选）</label>
        <textarea id="test-command" value={verificationDraft?.command ?? project.testCommand ?? ""} onChange={event => editVerification(event.target.value)} disabled={verificationBusy || !!project.settingsError} placeholder="填写已准备好的项目测试命令" rows={2} maxLength={2048} />
        <button className="text-link small" disabled={!!state?.busy || verificationBusy || !project.settingsRevision || verificationConflict === project.id} onClick={() => void saveVerification()}>保存验证命令</button>
        {project.settingsError && <p role="status">{errorText(project.settingsError)}</p>}
        {(verificationConflict === project.id || project.settingsError) && <button className="text-link small" disabled={verificationBusy} onClick={() => void refreshVerification()}>{verificationDraft ? "放弃草稿并重新读取" : "重新读取验证设置"}</button>}
        <p>命令在隔离副本内运行。实际执行并返回成功时标记验证通过，改动仍需审阅。未配置命令时保留工具记录，任务显示尚未验证。</p>
        <button className="text-link small" disabled={!!state?.busy} onClick={() => { setUndoProject(project); setSettings(false); }}>撤回最近一次应用</button>
      </div>}
      <div id="budget-anchor"/><BudgetSettings profileMode={profileMode} state={state} disabled={!!state?.busy || checkingConnection || busy} request={request} />
      <div className="settings-section"><h3>本地执行环境</h3>{([['engine', 'Codex 0.162.0'], ['shell', 'PowerShell 7.6.5'], ['node', 'Node 24.8.0']] as const).map(([key, label]) => <div className="setting-row" key={key}><span>{label}</span><span className={state?.runtime[key] ? "status-ok" : "status-missing"}>{state?.runtime[key] ? <><Check size={14} />版本校验通过</> : "未找到匹配版本"}</span></div>)}<p>{state?.runtime.bundled ? "运行环境随应用提供并校验；用户项目的依赖仍需提前准备。" : "开发版本使用已验证的本机运行环境。"}</p></div>
      <div className="settings-section"><h3>项目范围</h3><p>Windows 单包 JS/TS，源码与资源最多遍历 {PROJECT_ENTRY_LIMIT} 项，合计 16 MiB，单文件 1 MiB。普通预装依赖合计 64 MiB。</p><div className="setting-row"><span>所有项目 · 修改方式</span>{writeSwitch}</div>
        <p>从下一次修改任务生效。开启后，任务正常结束就写入项目。遇到冲突、删除文件或检查失败时转为手动审阅。未配置验证命令时也可写入，仍需自行验收。关闭后需手动应用。</p></div>
      <div className="settings-footer"><span>lcodex {state?.version}</span><span>个人 · 本地使用</span></div></section></div>}
  </div>;
}
