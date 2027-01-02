import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput, useStdin, useStdout, measureElement, type DOMElement } from "ink";
import { globFiles } from "../core/glob.js";
import { VERSION } from "../version.js";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { AgentInbox } from "../core/inbox.js";
import { probeMcpServer } from "../core/mcp.js";
import { describeMcpFlags, describeMcpTransport, mcpServerEntries, patchMcpServer, removeMcpServer, type McpServerEntry } from "../core/mcp-settings.js";
import type { UserQuestion } from "../core/question.js";
import type { ApprovalBroker } from "../web/approval.js";
import type { QuestionBroker } from "../web/question.js";
import { useJobQuestions } from "./job-questions.js";
import { planVerificationStatus, readVerifications } from "../core/plan.js";
import { GOAL_USAGE, goalRequest } from "../core/goal.js";
import { AgentRunner, initialMessages, sessionProfile, type Approval } from "../core/agent.js";
import { isFreeQuotaError, isFreeTierError, isModelTimeoutError, isUpstreamUnavailableError } from "../core/model-errors.js";
import { isZenFreeModel } from "../core/opencode-zen.js";
import { estimateMessagesTokens } from "../core/context.js";
import { loadConfig, readPersonalPermissions, refreshModelCatalogModels, saveConciseMode, saveMouseMode, savePermissionMode, savePersonalPermissions, savePreferredModel, saveTheme, saveUpdateSettings } from "../core/config.js";
import { canReviewOutsideShell, effectiveOutsidePolicy, withOutsidePolicy } from "../core/sandbox.js";
import type { OutsidePolicy } from "../core/types.js";
import { CODEX_DESTINATION, forgetModelAddress, rememberedModelAddress } from "../core/model-consent.js";
import { startModelCatalogRefresh } from "../core/model-catalog.js";
import { checkForUpdate, currentKind, downloadUpdate, installUpdate, startupCheckAllowed } from "../core/update.js";
import { shortNotes } from "../core/update-command.js";
import { writePrivateFile } from "../core/private-file.js";
import { configuredSecrets, redactSecrets } from "../core/redact.js";
import { ProviderAuthDialog } from "./provider-auth-dialog.js";
import { ProviderAddDialog } from "./provider-add-dialog.js";
import { RelayLoginDialog } from "./relay-login-dialog.js";
import { useDialogInput, type DialogInput } from "./dialog-input.js";
import { consumeCodexReset, formatCodexResetOutcome, formatCodexRateLimits, formatCodexUsage, readCodexRateLimits, readCodexUsage } from "../core/codex-account.js";
import type { JobStreamRecord, MeshChatMessage, MeshJob, MeshRuntime } from "../core/mesh/runtime.js";
import { jobPhase, jobPlan } from "../core/mesh/job-stream-view.js";
import { chatBlocks, jobBlocks } from "./mesh-transcript.js";
import { SessionStore } from "../core/session-store.js";
import { sharedHistory } from "../core/session-history.js";
import { liveSessions, type LiveSessionSnapshot } from "../core/live-session.js";
import { toJobStreamEvent } from "../core/mesh/agent-runner.js";
import { exportWorkReport, type ReportPeriod } from "../core/work-report.js";
import { summarizeToolArgs } from "../core/tools.js";
import { beginComputerAtStartup, checkPermissions, computerControl, computerSupported, unsupportedReason } from "../core/computer.js";
import type {
  AgentEvent,
  AgentMode,
  ChatMessage,
  LubanConfig,
  ModelRef,
  PendingInput,
  SessionRecord,
  ToolDefinition,
  VerificationRecord,
} from "../core/types.js";
import { HighlightedCodeLine } from "./markdown.js";
import { activeTheme, activeThemeId, applyTheme, findTheme, THEMES, theme, themeHasOverrides, themeIds } from "./theme.js";
import { sessionColor } from "./session-color.js";
import { sessionChoices } from "./session-picker.js";
import { toolLabel } from "./tool-labels.js";
import { Spinner, ThinkingLine, type LivePhase } from "./thinking-line.js";
import { SkinLoading } from "./skin-loading.js";
import { countConversationTurns, currentStreamLine } from "./transcript.js";
import { displayWidth, fitCells, layoutInput } from "./input-layout.js";
import { ui, uiLabel } from "./terminal-label.js";
import { terminalCapabilities } from "./terminal-capabilities.js";
import { StatusBar } from "./status-bar.js";
import { createTranscriptLayout, TranscriptLineView, type TranscriptLine } from "./transcript-lines.js";
import { selectedTranscriptText, selectionSpan, type SelectionPoint, type TranscriptSelection } from "./transcript-selection.js";
import { TextArea } from "./text-area.js";
import { ContextMenu, useContextMenu, type MenuItem } from "./context-menu.js";
import { DiffLine as CodeDiffLine } from "./execution-view.js";
import { listWindow, transcriptWindow, scrollPercent, scrollbarThumb } from "./scroll.js";
import { absolutePosition, ScrollBar, type LayoutNode } from "./scroll-bar.js";
import {
  MOUSE_WHEEL_DOWN,
  MOUSE_WHEEL_UP,
  cellIn,
  createMouseInputGuard,
  isLeftPress,
  isMotion,
  isRightPress,
  isWheel,
  parseMouseReports,
  screenRect,
  stripMouseReports,
  type MouseReport,
} from "./mouse-input.js";
import { buildTranscript, type TranscriptBlock } from "./transcript-blocks.js";
import { outcomeNote, type RunOutcome } from "./run-outcome.js";
import { verificationHeadline, verificationLine, verificationSummary, visibleVerifications } from "./verification-view.js";
import { workspaceDiff } from "../core/workspace-diff.js";
import { openWorkspace, workspaceArgument, WorkspaceSwitch } from "../core/workspace-switch.js";
import { historyFromSession, pushInputHistory, recallDown, recallUp } from "./input-history.js";
import { atToken, completeMention, expandAtMentions } from "../core/mentions.js";
import { buildCopyText, lastAssistantText, osc52CopySequence, readSystemClipboard, writeSystemClipboard } from "./clipboard.js";
import { clickTarget, findUrlAt, openExternal } from "./links.js";
import { buildSessionMarkdown, collectExportedEdits, defaultExportFilename, expandExportPath, summarizeEdits } from "./session-export.js";

const MODES: AgentMode[] = ["auto", "agent", "ask"];

/** Keep long Python/SSH payloads reviewable without pushing approval keys off screen. */
function ApprovalCommand({ command, width, height }: { command: string; width: number; height: number }): React.ReactElement {
  const lines = useMemo(() => layoutInput(command, 0, width, height).rows, [command, width, height]);
  const [offset, setOffset] = useState(0);
  const last = Math.max(0, lines.length - height);
  const first = Math.min(offset, last);
  useInput((_input, key) => {
    if (key.pageDown || key.downArrow) setOffset(value => Math.min(last, value + (key.pageDown ? height : 1)));
    if (key.pageUp || key.upArrow) setOffset(value => Math.max(0, value - (key.pageUp ? height : 1)));
  });
  return <Box flexDirection="column">
    {lines.slice(first, first + height).map((line, index) => <Text key={first + index} wrap="truncate-end">{line.text || " "}</Text>)}
    {lines.length > height ? <Text color={theme.dim}>{ui`命令 ${first + 1}–${Math.min(lines.length, first + height)}/${lines.length} 行 · ↑↓ / PgUp PgDn 查看完整命令`}</Text> : null}
  </Box>;
}
const CODEX_EFFORTS: Array<{ value: ModelRef["reasoningEffort"]; title: string; detail: string }> = [
  { value: undefined, title: "CLI default", detail: "Use Codex config.toml" },
  { value: "low", title: "Low", detail: "low" },
  { value: "medium", title: "Medium", detail: "medium" },
  { value: "high", title: "High", detail: "high" },
  { value: "xhigh", title: "Extra high", detail: "xhigh" },
  { value: "max", title: "Max", detail: "max" },
  { value: "ultra", title: "Ultra", detail: "ultra" },
];
/** Transcript rows per wheel notch, independent of the /details setting. */
const WHEEL_ROWS = 2;
/** Bounded per-job event buffer: the stream is a view, the session is the record. */
const MAX_MESH_STREAM_EVENTS = 1200;
const ACTIVE_JOB_STATUS = new Set(["queued", "pending", "working"]);
const OUTSIDE_LABELS: Record<OutsidePolicy, string> = {
  off: "关闭", files: "仅文件逐次确认", shell: "仅命令逐次确认", both: "文件和命令逐次确认",
};
const OUTSIDE_OPTIONS = Object.keys(OUTSIDE_LABELS) as OutsidePolicy[];

const COMMANDS = [
  ["/new", "new session"],
  ["/branch", "fork session at [n] messages"],
  ["/sessions", "open session"],
  ["/models", "switch model"],
  ["/mode", "auto / agent / ask"],
  ["/goal", "run until the goal is confirmed"],
  ["/clear", "clear conversation"],
  ["/settings", "current context"],
  ["/workspace", "[--create] <目录> 查看、切换或创建工作区，新开独立会话"],
  ["/token", "show the phone account login address"],
  ["/relay", "relay login · 登录中继账户"],
  ["/permissions", "默认设置 · 普通工具 / 终端命令 / 工作区外访问 / 手机共享 / Codex 授权"],
  ["/peers", "Mesh · 局域网与已配对的跨网电脑"],
  ["/ping", "ping <peer>"],
  ["/status", "local Codex quota / status <peer>"],
  ["/usage", "token activity / reset card"],
  ["/message", "message <peer> <text>"],
  ["/handoff", "handoff <peer> <task>"],
  ["/ask-all", "ask-all <task>"],
  ["/sync", "sync push|pull <peer> [mode]"],
  ["/jobs", "jobs [<id>] 展开远程任务过程"],
  ["/questions", "[序号] 回答当前工作区的手机/网页任务提问"],
  ["/inbox", "recent mesh messages"],
  ["/cancel-job", "cancel-job <id>"],
  ["/add-contact", "add-contact <name> <host> <port>"],
  ["/queue", "queue a task after the current task"],
  ["/pending", "list pending messages · Enter withdraws"],
  ["/mcp", "list MCP servers · test, enable, trust, remove"],
  ["/copy", "copy last answer to clipboard"],
  ["/export", "export session to markdown"],
  ["/report", "日报/周报/月报/年报：daily|weekly|monthly|yearly [日期] [路径]"],
  ["/plan", "show current task plan"],
  ["/verify", "verification records"],
  ["/theme", "terminal color scheme"],
  ["/skin", "皮肤与加载宠物 · ollobot / midnight / …"],
  ["/details", "expand / collapse execution details"],
  ["/concise", "极简输出 on / off：中间过程只闪在实时行"],
  ["/mouse", "鼠标归属 app（右键菜单、滚轮、拖选，默认）/ native（终端原生）"],
  ["/diff", "review code changes"],
  ["/mesh", "switch local conversation / mesh activity"],
  ["/computer", "computer control · on / off / status"],
  ["/help", "keyboard and commands"],
  ["/exit", "save and quit"],
] as const;

/** Read-only or view commands that execute immediately during a run, like codex:
 * a status query never waits behind the active task. */
const RUN_IMMEDIATE_COMMANDS = new Set([
  "/status", "/usage", "/ping", "/peers", "/jobs", "/inbox", "/cancel-job", "/add-contact",
  "/models", "/mode", "/settings", "/permissions",
  "/token",
  "/plan", "/theme", "/skin", "/details", "/concise", "/mouse", "/mesh", "/help", "/diff", "/verify",
  // /computer only touches the session flag; it never needs the model.
  "/computer",
  // /pending is the withdraw list: a wrongly queued task is noticed mid-run.
  "/pending",
  // /mcp only reads the config files; a toggle lands on the next start anyway.
  "/mcp",
]);

const COMMAND_USAGE: Record<string, string> = {
  "/workspace": "/workspace [--create] <目录> — 打开已有目录；--create 仅新建最后一级目录。不带参数查看当前工作区",
  "/report": "/report daily|weekly|monthly|yearly [YYYY-MM-DD] [输出路径] — 汇总本机所有项目会话",
  "/token": "/token — 查看手机账号登录地址（不显示令牌）",
  "/relay": "/relay login [中继地址] — 登录中继账户，自动保存设备令牌",
  "/mode": "/mode auto|agent|ask",
  "/goal": GOAL_USAGE,
  "/theme": "/theme [名称] — 不带参数列出全部配色，带名称即时切换并保存",
  "/skin": "/skin [名称] — 选择皮肤与加载动画，例如 /skin ollobot；/skin midnight 恢复默认",
  "/permissions": "/permissions ask|edits|allow|terminal-on|terminal-off|outside-off|outside-files|outside-shell|outside-both|phone-on|phone-off|codex-on|codex-off|forget-model",
  "/queue": "/queue <task> — current task finishes first",
  "/pending": "/pending — 待处理消息列表：↑↓ 选择，Enter 撤回，Esc 关闭",
  "/computer": "/computer [on|off|status] — 允许/收回电脑操控（截屏、鼠标、键盘）；不带参数在开/关之间切换，按 Esc 中断任务时也会收回",
  "/mcp": "/mcp — MCP 服务列表：↑↓ 选择，Enter 试连，e 启停，t 信任，x 删除（再按一次确认），Esc 关闭",
  "/concise": "/concise [on|off] — 极简输出：工具调用、编辑记录和过程说明都只在实时行闪过，对话里只留你的问题和最终结论；不带参数在开/关之间切换",
  "/mouse": "/mouse [native|app] — app（默认）右键打开复制粘贴菜单、拖选即复制、滚轮滚动转录（不展开详情）、点击打开链接；native 用终端自己的右键、选区和滚轮。不带参数切换，设置会保存",
  "/export": "/export [文件名|路径] — markdown transcript (默认 luban-export-<项目>-<sessionId>.md)",
  "/peers": "/peers [lan|relay] — 查看所有协作设备，或只看局域网、跨网电脑",
  "/ping": "/ping <peer>",
  "/jobs": "/jobs [<job-id>] — 列出最近的 mesh 任务，给出 id 时在主流程里展开它的完整执行过程",
  "/status": "/status [peer] — 本地额度或远端节点状态",
  "/usage": "/usage [daily|weekly|cumulative|reset]",
  "/message": "/message <peer> <text>",
  "/handoff": "/handoff <peer> <task>",
  "/ask-all": "/ask-all <task>",
  "/sync": "/sync push|pull <peer> [auto|git|chunk]",
  "/cancel-job": "/cancel-job <id>",
  "/add-contact": "/add-contact <name> <host> <tcp-port> [udp-port]",
};

/**
 * Rewrite the command token to its canonical lowercase spelling.
 *
 * `/EXPORT` and `/Help` name real commands, but the dispatch branches compare
 * against the literal table entries, so a wrong-case line used to skip all of
 * them and land on the unknown-command notice. Only the first token is
 * touched; the argument keeps the user's own casing.
 */
export function canonicalCommand(value: string): string {
  if (!value.startsWith("/")) return value;
  const boundary = value.search(/\s/u);
  const token = (boundary < 0 ? value : value.slice(0, boundary)).toLowerCase();
  if (boundary < 0) return token;
  // Arguments keep the user's own casing: only the command token is a name.
  return `${token}${value.slice(boundary)}`;
}

/**
 * A mistyped command has to say so.
 *
 * `Unknown command: /foo` on its own left the user with no next move: the list
 * of real commands was only in `/help`, one command further away. Name the
 * closest candidates inline, fall back to the command list when nothing looks
 * like what was typed, and keep the argument the user actually typed.
 */
export function unknownCommandMessage(command: string, argument: string): string {
  const bare = command.replace(/^\//u, "").toLowerCase();
  // An exact match is not "unknown" — the dispatcher decides what it means.
  const known = COMMANDS.some(([name]) => name === command);
  if (known) return "";
  // A mistyped case (`/EXPORT`, `/Help`) is still a real command: resolve it
  // rather than reporting it as unknown, which is what used to happen because
  // the early `/export` and `/queue` branches compared the raw line verbatim.
  const correct = COMMANDS.find(([name]) => name.slice(1).toLowerCase() === bare);
  if (correct) return "";
  const candidates = bare.length >= 2
    ? COMMANDS.filter(([name]) => {
      const target = name.slice(1);
      // A substring either way is a clear signal; otherwise stay strict, so
      // `/hel` offers `/help` and not every command one edit away.
      return target.includes(bare) || bare.includes(target) || levenshtein(target, bare) <= 1;
    }).slice(0, 3).map(([name]) => name)
    : [];
  const tried = command + (argument ? ` ${argument}` : "");
  if (!candidates.length) {
    return ui`未知指令 ${tried} · 输入 /help 查看全部命令`;
  }
  return ui`未知指令 ${tried} · 你想用 ${candidates.join(" / ")} 吗？`;
}

/** Small edit distance, used only to suggest a command the user meant. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length || !b.length) return Math.max(a.length, b.length);
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length]!;
}


const TASK_PATTERN = /(fix|build|implement|create|write|change|refactor|test|debug|deploy|修复|开发|实现|创建|编写|修改|重构|测试|调试|部署)/i;

function resolvedMode(mode: AgentMode, prompt: string): AgentMode {
  if (mode !== "auto") return mode;
  // Only an explicit ASK selection enforces read-only access. Keyword misses in
  // AUTO must not silently block legitimate tasks in other languages.
  return TASK_PATTERN.test(prompt) ? "agent" : "auto";
}

interface ToolTrace {
  id: string;
  name: string;
  detail: string;
  status: "running" | "done" | "failed";
  elapsedMs?: number;
  preview?: string;
  editPreview?: string;
}

interface ActivityEntry {
  id: string;
  text: string;
  tone?: "muted" | "accent" | "green" | "red";
  /** Messages known when it arrived; places the note inside the transcript. */
  at: number;
  after?: ChatMessage;
}

interface ApprovalRequest {
  tool: ToolDefinition;
  args: Record<string, unknown>;
  resolve(value: Approval): void;
}

interface QuestionRequest {
  jobId?: string;
  question: UserQuestion;
  resolve(value: string): void;
  reject(error: Error): void;
}

interface DialogState {
  type: "model-providers" | "models" | "provider-auth" | "provider-add" | "codex-effort" | "sessions" | "diff" | "verify" | "info" | "codex-reset" | "export" | "theme" | "pending" | "mcp" | "relay-login";
  index: number;
  provider?: string;
  relayUrl?: string;
  parentIndex?: number;
  parentQuery?: string;
  modelIndex?: number;
  modelQuery?: string;
  modelId?: string;
  creditId?: string;
  title?: string;
  content?: string;
  wrapLines?: boolean;
  loading?: string;
}

export interface AppProps {
  config: LubanConfig;
  fleet?: import("../core/fleet-tools.js").TerminalFleet;
  mesh?: MeshRuntime;
  resume?: string;
  initialPrompt?: string;
  mobileLink?: string;
  /** Relay reconnects arrive here instead of Ink's console, which would erase
   * and repaint the whole frame (a visible flash on a remote terminal). */
  subscribeRelayLog?: (listener: (message: string) => void) => () => void;
  /** Shared with the web server so a phone watching this session can answer a
   * question or an approval the terminal is showing (see askUser/approveTool). */
  questions?: QuestionBroker;
  approvals?: ApprovalBroker;
}


function oneLine(value: string, limit = 80): string {
  return fitCells(value.trim().replaceAll(/\s+/gu, " "), limit, ui`…`);
}

/** Home-relative path for notices, so a message names the file without a wall of text. */
function shortPath(path: string): string {
  const home = homedir();
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

/** First whitespace-delimited token of a submitted line, lowercased. */
function commandOf(value: string): string {
  const boundary = value.search(/\s/u);
  return (boundary < 0 ? value : value.slice(0, boundary)).toLowerCase();
}

/** Everything after the first token of a submitted line. */
function argumentOf(value: string): string {
  const boundary = value.search(/\s/u);
  return boundary < 0 ? "" : value.slice(boundary).trim();
}

function modeColor(mode: AgentMode | "chat"): string {
  if (mode === "agent") return theme.accent;
  if (mode === "ask") return theme.green;
  return theme.accent;
}

function modeLabel(mode: AgentMode | "chat"): string {
  return mode[0]!.toUpperCase() + mode.slice(1);
}

function toolHistory(messages: ChatMessage[], edits: SessionRecord["edits"] = []): ToolTrace[] {
  const entries: ToolTrace[] = [];
  const byId = new Map<string, ToolTrace>();
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) {
      let args: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(call.function.arguments || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
      } catch { /* malformed arguments are represented by the tool result */ }
      const entry: ToolTrace = { id: call.id, name: call.function.name, detail: summarizeToolArgs(call.function.name, args), status: "running" };
      entries.push(entry);
      byId.set(call.id, entry);
    }
    if (message.role === "tool" && message.tool_call_id) {
      const entry = byId.get(message.tool_call_id);
      if (entry) {
        entry.status = String(message.content ?? "").startsWith("TOOL ERROR:") ? "failed" : "done";
        entry.preview = String(message.content ?? "").slice(0, 1200);
        entry.editPreview = message.editPreview || (String(message.content).startsWith("Edited ") ? String(message.content) : undefined);
      }
    }
  }
  return [...edits.filter(edit => !byId.has(edit.id)).map(edit => ({ id: edit.id, name: edit.name, detail: "", status: "done" as const, editPreview: edit.preview })), ...entries];
}

function ToolTraceView({ trace }: { trace: ToolTrace }) {
  const color = trace.status === "failed" ? theme.red : theme.muted;
  return (
    <Box paddingLeft={3} height={1} overflow="hidden">
      {trace.status === "running" ? <Spinner color={theme.accent} /> : <Text color={color}>{trace.status === "failed" ? ui`×` : ui`→`}</Text>}
      <Text color={color}> {toolLabel(trace.name)}</Text>
      <Text color={theme.dim} wrap="truncate-end">  {trace.detail}</Text>
      {trace.elapsedMs !== undefined ? <Text color={theme.dim}>  {(trace.elapsedMs / 1000).toFixed(1)}s</Text> : null}
      {trace.status === "failed" && trace.preview ? <Text color={theme.red}>  {trace.preview}</Text> : null}
    </Box>
  );
}


function DiffDialog({ diff }: { diff: Awaited<ReturnType<typeof workspaceDiff>> | null }) {
  if (!diff) return <Text color={theme.dim}>{ui`正在读取工作区变更…`}</Text>;
  if (!diff.files.length) return <Text color={theme.dim}>当前工作区没有检测到 Git 修改。</Text>;
  const lines = diff.patch.split("\n").slice(-Math.max(10, 500));
  return <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1} flexShrink={0}>
    <Text color={theme.accent} bold>{ui`代码变更 · ${diff.files.length} 个文件 · Esc 返回`}</Text>
    {diff.files.map(file => <Text key={`${file.status}-${file.path}`} color={theme.muted}>{file.status} {file.path}</Text>)}
    <Box flexDirection="column" marginTop={1}>
      {lines.map((line, index) => {
        if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) return <CodeDiffLine key={`${index}-${line}`} line={line} />;
        return <Text key={`${index}-${line}`} color={theme.dim}>{line || " "}</Text>;
      })}
    </Box>
  </Box>;
}

/** /export confirmation: the target file is shown before anything is written,
 * and the name stays editable. An empty value keeps the default name. */
function ExportDialog({ value, defaultName, dest }: { value: string; defaultName: string; dest: string }) {
  return (
    <Box flexDirection="column" backgroundColor={theme.panel} paddingX={2} paddingY={1} marginX={2} flexShrink={0}>
      <Text color={theme.primary} bold>{ui`导出 Markdown · Enter 确认写入 · Esc 取消 · Ctrl+U 清空`}</Text>
      <Box marginTop={1}>
        <Text color={theme.muted}>文件名 </Text>
        {value ? <Text color={theme.text} wrap="truncate-start">{value}</Text> : <Text color={theme.dim}>{ui`${defaultName}（默认 · 直接输入可改名）`}</Text>}
        <Text color={theme.accent}>{ui`▏`}</Text>
      </Box>
      <Box><Text color={theme.dim}>保存到 </Text><Text color={theme.dim} wrap="truncate-start">{dest}</Text></Box>
    </Box>
  );
}

/** Read-only command output shown in a dismissible dialog so an active run is
 * never interrupted by a status query answering mid-flight. */
function InfoDialog({ title, lines, width, height, loading, measureLine, inputRef }: {
  title: string; lines: string[]; width: number; height: number; loading?: string;
  inputRef: React.RefObject<DialogInput | null>;
  /** Hands back one rendered row so a click on a link can be resolved to it. */
  measureLine?: (index: number, node: unknown) => void;
}) {
  const [offset, setOffset] = useState(0);
  // Header, two borders and optional progress row stay on screen.
  const count = Math.max(1, height - 3 - Number(Boolean(loading)));
  const last = Math.max(0, lines.length - count);
  const first = Math.min(offset, last);
  useDialogInput(inputRef, (_input, key) => {
    const delta = key.pageDown ? count : key.pageUp ? -count : key.downArrow ? 1 : key.upArrow ? -1 : 0;
    if (delta) setOffset(current => Math.max(0, Math.min(last, Math.min(current, last) + delta)));
  });
  const range = last ? ui` · ${first + 1}–${first + count}/${lines.length} · PgUp/PgDn` : "";
  return <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1} flexShrink={0}>
    <Text color={theme.accent} bold>{fitCells(ui`${title}${range} · Esc/Enter 返回`, width, ui`…`)}</Text>
    {lines.slice(first, first + count).map((line, index) => (
      <Box key={first + index} height={1} flexShrink={0} ref={(node) => { measureLine?.(first + index, node); }}>
        <Text color={theme.muted} wrap="truncate-end">{fitCells(line, width, ui`…`) || " "}</Text>
      </Box>
    ))}
    {loading ? <Box height={1} flexShrink={0}><Spinner color={theme.accent} /><Text color={theme.muted}> {loading}</Text></Box> : null}
  </Box>;
}

function ResetDialog({ content }: { content: string }) {
  return <Box flexDirection="column" borderStyle="round" borderColor={theme.yellow} paddingX={1} flexShrink={0}>
    <Text color={theme.yellow} bold>使用 Codex 重置卡？</Text>
    {content.split("\n").map((line, index) => <Text key={index} color={theme.muted}>{line}</Text>)}
    <Text color={theme.accent}>{ui`Enter 确认使用一张 · Esc 取消`}</Text>
  </Box>;
}

function themeSavedNotice(item: (typeof THEMES)[number]): string {
  return ui`主题 ${item.id} · ${item.label} · ${item.mode === "light" ? "亮色" : "暗色"} · ${uiLabel(item.description)} · 已保存`;
}

/** Swatch order for a theme row: the hues that carry status at a glance. */
const SWATCH_KEYS = ["accent", "green", "yellow", "red", "purple", "text"] as const;

/** Keep the selected item on screen even on a 25-row Windows console. */
function pickerStart(total: number, index: number, count: number): number {
  return Math.min(Math.max(0, index - Math.floor(count / 2)), Math.max(0, total - count));
}

/**
 * Picker for the terminal color scheme. Every palette is previewed with its own
 * swatches, so the choice is made by looking at the colors rather than by
 * reading names - the whole point of offering several schemes. The highlighted
 * row is painted onto the workbench as it moves, which is why `index` comes
 * from the keyboard handler rather than from the palette module.
 */
function ThemeDialog({ index, preview, height, width }: { index: number; preview: boolean; height: number; width: number }) {
  const active = activeThemeId();
  const hints = height >= 9;
  const fit = (value: string) => fitCells(value, width, ui`…`);
  // Borders, title, scroll indicators, optional hints and pet preview.
  const count = Math.max(1, Math.min(12, height - 5 - (hints ? 2 : 0) - (preview ? 2 : 0)));
  const start = pickerStart(THEMES.length, index, count);
  const end = start + count;
  const visible = THEMES.slice(start, end);
  return <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1} flexShrink={0}>
    <Text color={theme.accent} bold>{fit(ui`主题 · ${active} · ↑/↓ 预览 · Enter 确认 · Esc 取消`)}</Text>
    {hints ? <>
      <Text color={theme.dim}>{fit("/theme <名称> 即时切换并写入 ~/.luban/node-preferences.json")}</Text>
      <Text color={theme.dim}>{fit(ui`/skin ollobot 启用宠物皮肤 · config.json 可自定义 theme 和 colors`)}</Text>
    </> : null}
    {start > 0 ? <Text color={theme.dim}>{ui`  ↑ 还有 ${start} 个配色`}</Text> : null}
    {visible.map((item, offset) => {
      const row = start + offset;
      const current = item.id === active ? ui` · 当前` : "";
      const description = ui`  ${item.mode === "light" ? "亮色" : "暗色"} · ${uiLabel(item.description)}`;
      const available = width - 2 - 16 - SWATCH_KEYS.length - displayWidth(current);
      return (
        <Text key={item.id} wrap="truncate-end" backgroundColor={row === index ? theme.selected : undefined}>
          <Text color={item.id === active ? theme.green : theme.dim} bold>{row === index ? ui`▸ ` : "  "}</Text>
          <Text color={item.id === active ? theme.green : theme.primary}>{item.id.padEnd(16)}</Text>
          {SWATCH_KEYS.map((key) => <Text key={key} color={item.palette[key]}>{ui`■`}</Text>)}
          <Text color={theme.muted}>{fitCells(description, available, ui`…`)}</Text>
          {current ? <Text color={theme.green}>{current}</Text> : null}
        </Text>
      );
    })}
    {end < THEMES.length ? <Text color={theme.dim}>{ui`  ↓ 还有 ${THEMES.length - end} 个配色`}</Text> : null}
    {preview ? <SkinLoading /> : null}
  </Box>;
}

/**
 * Verification records are the runtime's evidence that a command was actually
 * run. This panel shows every record for the session, not only the latest one,
 * so a failing check cannot be hidden behind a later passing one.
 */
function VerifyDialog({ records, gate }: { records: VerificationRecord[]; gate: { verified: boolean; detail: string } }) {
  const summary = verificationSummary(records, gate);
  if (!summary.total) {
    return <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1} flexShrink={0}>
      <Text color={theme.accent} bold>{ui`验证记录 · Esc 返回`}</Text>
      <Text color={theme.dim}>本次会话还没有记录验证。Agent 需要运行测试或检查并调用 record_verification。</Text>
    </Box>;
  }
  const visible = visibleVerifications(records);
  return <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1} flexShrink={0}>
    <Text color={theme.accent} bold>{ui`验证记录 · ${verificationHeadline(summary)} · Esc 返回`}</Text>
    <Text wrap="truncate-end">
      <Text color={summary.verified ? theme.green : theme.yellow} bold>{summary.verified ? ui`✓ 计划已完成步骤均有通过记录` : ui`○ 尚未满足验证门禁`}</Text>
      <Text color={theme.dim}>  {summary.detail}</Text>
    </Text>
    {visible.map((record) => {
      const line = verificationLine(record);
      return <Box key={record.id} flexDirection="column" marginTop={1}>
        <Text wrap="truncate-end">
          <Text color={record.status === "passed" ? theme.green : theme.red} bold>{line.marker} </Text>
          <Text color={theme.primary}>{line.command}</Text>
          <Text color={theme.dim}>  {line.at}</Text>
        </Text>
        {line.output ? <Text color={theme.muted} wrap="truncate-end">  {line.output}</Text> : null}
      </Box>;
    })}
    {summary.total > visible.length ? <Text color={theme.dim}>{ui`只显示最近 ${visible.length} 条 · 共 ${summary.total} 条`}</Text> : null}
  </Box>;
}

function Header({ config, mode, sessionTitle, mesh, computerOn, columns }: { config: LubanConfig; mode: AgentMode | "chat"; sessionTitle: string; mesh?: MeshRuntime; computerOn?: boolean; columns: number }) {
  const online = mesh?.peers().filter((peer) => peer.online).length || 0;
  const width = columns - 4;
  const marker = ui`…`;
  const control = computerOn ? ui` · ⌁ 电脑操控` : "";
  const concise = config.concise ? ui` · 极简` : "";
  const version = columns >= 60 ? ui` · v${VERSION}` : "";
  const peers = mesh && columns >= 90 ? ui`mesh ${online} online  ·  ` : "";
  // Reserve space for the mode and safety indicators before fitting either
  // variable-length name. Keep the useful end of a provider/model identifier.
  const remaining = width - displayWidth(modeLabel(mode) + control + concise + version + peers) - 2;
  const model = fitCells(config.model.id, Math.min(Math.floor(width * 0.45), remaining - 10), marker, true);
  const directory = fitCells(basename(config.workspace), remaining - displayWidth(model) - 3, marker, true);
  return (
    <Box flexDirection="column" paddingX={2} paddingY={1} flexShrink={0}>
      <Box justifyContent="space-between" height={1} overflow="hidden">
        <Text wrap="truncate-end">
          <Text color={modeColor(mode)} bold>{modeLabel(mode)}</Text>
          {directory ? <Text color={theme.primary} bold>{ui` · ${directory}`}</Text> : null}
          <Text color={theme.red} bold>{control}</Text>
          <Text color={theme.dim}>{version}</Text>
          <Text color={theme.accent} bold>{concise}</Text>
        </Text>
        <Text color={theme.muted} wrap="truncate-start">
          {peers ? <Text color={online ? theme.green : theme.dim}>{peers}</Text> : null}{model}
        </Text>
      </Box>
      <Text color={theme.muted} wrap="truncate-end">{oneLine(sessionTitle || "New session", width)}</Text>
    </Box>
  );
}

function helpText(mouse: "native" | "app"): string {
  return [
    ui`Shift+Tab 模式 · Ctrl+P 模型 · Ctrl+O 会话 · Esc 取消`,
    ui`↑↓ 历史 · PgUp/PgDn 翻页 · Ctrl+J 换行 · @ 文件补全`,
    mouse === "app"
      ? ui`右键打开菜单 · ↑↓ 选择，Enter 确认，Esc 关闭 · 拖选即复制`
      : "终端原生选择：拖选后用 Ctrl+Shift+C 或右键复制，或开启选中即复制",
    "Ctrl+Y 或 /copy 复制回答与工具记录",
    ui`Ctrl+C 复制选区，无选区时同 Ctrl+Y · Esc 中断任务 · Ctrl+D 或 /exit 保存并退出`,
    "直接输入任务，!command 执行 shell，/ 命令补全（含参数用法）",
    "运行中可继续输入补充指令，/queue 排队下一任务，/pending 撤回",
    "/questions [序号] 回答手机/网页任务的提问，Esc 只暂藏",
    "/workspace [--create] <目录> 切换或创建工作区，开始独立会话",
    "/computer on|off 允许或收回电脑操控（截屏、鼠标、键盘）",
    "  按 Esc 中断任务时会一并收回电脑操控权限",
    "/concise on|off 只在实时行显示过程，对话里保留问题与结论，设置会保存",
    "/mouse native|app 切换终端原生选区和 luban 鼠标操作，设置会保存",
    "  app（默认）支持高对比选区、滚轮滚动转录、滚动条和点击链接",
    "运行中即时执行：/status /usage /peers /jobs /models /mode",
    "  /settings /permissions /plan /mesh /help",
    "常用命令：/new /sessions /relay /theme /skin /details /verify /export",
  ].join("\n");
}


function Welcome({ config, mesh, width, height }: { config: LubanConfig; mesh?: MeshRuntime; width: number; height: number }) {
  const compact = height < (mesh ? 12 : 11) || width < 22;
  const plain = terminalCapabilities().plainGlyphs;
  const fit = (value: string) => fitCells(value, width, ui`…`, true);
  const shortcuts = ui`/ commands  ·  ! shell  ·  Shift+Tab modes`;
  return (
    <Box flexDirection="column" alignItems="center" justifyContent="center" flexGrow={1}>
      {compact ? <Text color={theme.primary} bold>l u b a n</Text>
      : activeThemeId() === "new-year" ? <>
        <Text color={theme.accent}>{plain ? ".    *    .    *    ." : "·    ✦    ·    ✦    ·"}</Text>
        <Text color={theme.primary} bold>{ui`🏮    l u b a n    🏮`}</Text>
        <Text color={theme.accent} bold>新年快乐</Text>
      </> : <>
        <Text color={theme.dim}>{plain ? ".          *       ." : "·          ✦       ·"}</Text>
        <Text color={theme.primary} bold>{plain ? "*     l u b a n     ." : "✦     l u b a n     ·"}</Text>
        <Text color={theme.dim}>{plain ? "     .          *" : "     ·          ✦"}</Text>
      </>}
      {!compact ? <Text color={theme.muted}>luban v{VERSION}</Text> : null}
      {/* Reserve the gaps explicitly. A shrinking row with marginTop can get
          zero content height from Yoga and paint on top of its next sibling. */}
      {!compact ? <Box height={1} flexShrink={0} /> : null}
      <Text color={theme.muted} wrap="truncate-start">{fit(config.workspace)}</Text>
      {!compact ? <Text color={theme.dim}>{fit(config.model.id)}</Text> : null}
      {mesh && !compact ? <Text color={theme.dim}>{fit(ui`mesh · ${config.mesh.nodeName} · ${mesh.peers().filter(peer => peer.online).length} online`)}</Text> : null}
      {height >= 5 ? <Box height={compact ? 1 : 2} flexShrink={0} /> : null}
      {height >= 5 ? <Text color={theme.muted}>{width >= 33 ? "Ask a question or describe a task" : "Ask a question"}</Text> : null}
      {height >= 3 ? <Text color={theme.dim}>{displayWidth(shortcuts) <= width ? shortcuts : ui`/ commands  ·  ! shell`}</Text> : null}
    </Box>
  );
}

export function commandMatches(input: string): typeof COMMANDS[number][] {
  if (!input.startsWith("/") || /\s/u.test(input)) return [];
  const needle = input.toLowerCase();
  const prefix = COMMANDS.filter(([name]) => name.startsWith(needle));
  const rest = needle.length > 2
    ? COMMANDS.filter(([name]) => !name.startsWith(needle) && name.includes(needle.slice(1)))
    : [];
  return [...prefix, ...rest];
}

export function argumentMatches(input: string): string[] {
  const match = /^(\/\S+)\s+(\S*)$/u.exec(input);
  if (!match) return [];
  const command = match[1]!.toLowerCase();
  const options = command === "/report" ? ["daily", "weekly", "monthly", "yearly"] : command === "/mode" ? MODES
    : command === "/permissions" ? ["ask", "edits", "allow", "terminal-off", "terminal-on", ...OUTSIDE_OPTIONS.map(policy => `outside-${policy}`), "forget-model", "phone-off", "phone-on", "codex-off", "codex-on"]
      : command === "/concise" ? ["on", "off"]
        : command === "/mouse" ? ["native", "app"]
      : command === "/relay" ? ["login"]
      : command === "/peers" ? ["lan", "relay"]
      : command === "/theme" || command === "/skin" ? THEMES.map((item) => item.id)
        : command === "/sync" ? ["push", "pull"] : [];
  return options.filter((option) => option.startsWith(match[2]!.toLowerCase()));
}

/**
 * What a submitted line should become once completions are taken into account.
 *
 * Enter accepts the highlighted suggestion the same way Tab does, so typing
 * `/mod` and pressing Enter runs `/mode` instead of reporting an unknown
 * command. An exact command or argument, and anything that is not a slash
 * command, is left untouched.
 */
export function resolveCompletion(value: string, index: number): string {
  if (!value.startsWith("/")) return value;
  if (!/\s/u.test(value)) {
    const matches = commandMatches(value);
    if (!matches.length || matches.some(([name]) => name === value.toLowerCase())) return value;
    return matches[Math.min(Math.max(0, index), matches.length - 1)]![0];
  }
  const options = argumentMatches(value);
  if (!options.length || options.includes(argumentOf(value).toLowerCase())) return value;
  return `${commandOf(value)} ${options[Math.min(Math.max(0, index), options.length - 1)]!}`;
}

function CommandHints({ input, index, height }: { input: string; index: number; height: number }) {
  if (!input.startsWith("/")) return null;
  const visibleRows = Math.max(1, Math.min(8, height - 4));
  if (!input.includes(" ")) {
    const matches = commandMatches(input);
    if (!matches.length) return null;
    const start = pickerStart(matches.length, index, visibleRows);
    return (
      <Box flexDirection="column" backgroundColor={theme.panel} paddingX={2} paddingY={1} marginX={1}>
        <Text color={theme.dim} wrap="truncate-end">{ui`命令 · ↑↓ 选择 · Tab 补全 · ${Math.min(index + 1, matches.length)}/${matches.length}`}</Text>
        {matches.slice(start, start + visibleRows).map(([name, description], offset) => (
          <Box key={name} height={1} backgroundColor={start + offset === index ? theme.selected : undefined}>
            <Text color={start + offset === index ? theme.accent : theme.dim}>{start + offset === index ? ui`› ` : "  "}</Text>
            <Box width={14} flexShrink={0}><Text color={theme.primary} bold={start + offset === index}>{name}</Text></Box>
            <Text color={theme.muted} wrap="truncate-end">{uiLabel(description)}</Text>
          </Box>
        ))}
      </Box>
    );
  }
  const command = input.slice(0, input.search(/\s/u)).toLowerCase();
  const usage = COMMAND_USAGE[command];
  if (!usage) return null;
  const options = argumentMatches(input);
  const start = pickerStart(options.length, index, visibleRows);
  return (
    <Box flexDirection="column" backgroundColor={theme.panel} paddingX={2} paddingY={1} marginX={1}>
      <Text><Text color={theme.dim}>{ui`用法 · `}</Text><Text color={theme.primary}>{uiLabel(usage)}</Text></Text>
      {options.length ? <Text color={theme.dim} wrap="truncate-end">{ui`↑↓ 选择 · Tab 补全参数 · ${Math.min(index + 1, options.length)}/${options.length}`}</Text> : null}
      {options.slice(start, start + visibleRows).map((option, offset) => <Text key={option} backgroundColor={start + offset === index ? theme.selected : undefined} color={start + offset === index ? theme.accent : theme.muted}>{start + offset === index ? ui`› ` : "  "}{option}</Text>)}
    </Box>
  );
}

function AtHints({ input, files }: { input: string; files: string[] }) {
  const token = atToken(input);
  if (token === null || !files.length) return null;
  const needle = token.toLowerCase();
  const matches = files.filter((file) => file.toLowerCase().includes(needle)).slice(0, 5);
  if (!matches.length) return null;
  return (
    <Box flexDirection="column" backgroundColor={theme.panel} paddingX={2} paddingY={1} marginX={1}>
      <Text color={theme.dim} wrap="truncate-end">{ui`FILES · Tab 补全 @${token || ui`…`}（@path 会随消息发送给模型）`}</Text>
      {matches.map((file) => (
        <Text key={file} color={theme.primary} wrap="truncate-start">@{file}</Text>
      ))}
    </Box>
  );
}

export function SelectDialog({
  title,
  rows,
  index,
  query,
  activeKey,
  back = false,
  width = 76,
  height = 20,
}: {
  title: string;
  rows: Array<{ key: string; title: string; detail: string; project?: string; date?: string; turns?: number; color?: string }>;
  index: number;
  query?: string;
  activeKey?: string;
  back?: boolean;
  width?: number;
  height?: number;
}) {
  // Reserve the heading and shortcuts first. Only the selection may wrap into
  // spare rows, so long commands above it can't push it off the screen.
  const padding = height < 9 ? 0 : 1;
  const room = height - 2 - 3 * padding;
  const indicators = room >= 3;
  const count = Math.max(1, Math.min(12, room - (indicators && rows.length > Math.min(room, 12) ? 2 : 0)));
  const start = pickerStart(rows.length, index, count);
  const suffix = ui` · ${rows.length} 条`;
  const filter = query ? ui` · filter: ${query}` : "";
  const heading = fitCells(title, width - displayWidth(suffix) - Math.min(displayWidth(filter), Math.floor(width / 2)), ui`…`);
  const navigation = ui`↑↓ navigate · enter select · ${back ? ui`← / esc back` : "esc close"}${query !== undefined ? ui` · 直接输入过滤` : ""}`;
  const compact = ui`↑↓ 选择 · Enter 确认 · Esc ${back ? "返回" : "关闭"}`;
  return (
    <Box flexDirection="column" height={Math.max(3, height)} flexShrink={0}>
      <Box flexDirection="column" backgroundColor={theme.panel} paddingX={2} paddingY={padding}>
        <Box height={1} flexShrink={0}>
          <Text color={theme.primary} bold>{heading}<Text color={theme.dim}>{suffix}</Text><Text color={theme.muted}>{fitCells(filter, width - displayWidth(heading + suffix), ui`…`, true)}</Text></Text>
        </Box>
        {indicators && start > 0 ? <Box flexShrink={0}><Text color={theme.dim}>{ui`  ↑ 还有 ${start} 条`}</Text></Box> : null}
        {rows.slice(start, start + count).map((row, offset) => {
          const selected = start + offset === index;
          const active = row.key === activeKey ? ui` ●当前` : "";
          const name = oneLine(row.title, width - 4 - displayWidth(active));
          const detail = `  ${row.date ?? row.detail}`;
          const cells = width - 4 - displayWidth(name + active);
          return (
            <Box key={row.key} backgroundColor={selected ? theme.selected : undefined} paddingX={1}
              height={selected ? undefined : 1} minHeight={1} overflow="hidden">
              {/* A single text run prevents flex items from overlapping half a wide glyph. */}
              <Text>
                <Text color={selected ? theme.accent : theme.dim}>{selected ? ui`› ` : "  "}</Text>
                <Text color={row.color ?? theme.primary} bold={selected || Boolean(active)}>{name}</Text>
                <Text color={theme.green}>{active}</Text>
                {row.project ? <Text color={row.color ?? theme.muted}>  {row.project}</Text> : null}
                <Text color={theme.dim}>{selected || row.project ? detail : fitCells(detail, cells, ui`…`)}</Text>
                {row.turns !== undefined ? <Text color={theme.yellow}>  {row.turns}轮</Text> : null}
              </Text>
            </Box>
          );
        })}
        {indicators && start + count < rows.length ? <Box flexShrink={0}><Text color={theme.dim}>{ui`  ↓ 还有 ${rows.length - start - count} 条`}</Text></Box> : null}
        {!rows.length ? <Text color={theme.dim}>{ui`无匹配 · 退格修改过滤`}</Text> : null}
        <Box marginTop={padding} flexShrink={0}><Text color={theme.dim}>{displayWidth(navigation) <= width ? navigation : fitCells(compact, width, ui`…`)}</Text></Box>
      </Box>
    </Box>
  );
}

export function App({ config: startupConfig, mesh, fleet, resume, initialPrompt, mobileLink, subscribeRelayLog, questions, approvals }: AppProps) {
  // Do not mutate the startup config shared with the mesh and Web servers.
  const [initialConfig] = useState<LubanConfig>(() => ({ ...startupConfig, localModelConsent: true }));
  const { exit } = useApp();
  const { stdout } = useStdout();
  const { stdin } = useStdin();
  const [terminalSize, setTerminalSize] = useState(() => ({ columns: stdout.columns || 80, rows: stdout.rows || 30 }));
  useEffect(() => {
    // Ink relayouts its existing tree on resize, but does not re-run App. A
    // reconnected VS Code terminal can therefore retain the old root height
    // and leave the composer below the visible screen until another command
    // happens to update React state.
    const onResize = (): void => setTerminalSize({ columns: stdout.columns || 80, rows: stdout.rows || 30 });
    stdout.on("resize", onResize);
    onResize();
    return () => { stdout.off("resize", onResize); };
  }, [stdout]);
  useEffect(() => {
    if (!subscribeRelayLog) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeRelayLog((message) => {
      setRelayNotice(oneLine(message, 96));
      if (timer) clearTimeout(timer);
      // A reconnect notice is transient: leaving "relay connected" on screen for
      // the rest of the session would read as a stuck status row.
      timer = setTimeout(() => setRelayNotice(""), 8000);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [subscribeRelayLog]);
  const [config, setConfig] = useState(initialConfig);
  // The startup check and the desktop menu need the current settings without
  // re-running their effects whenever a preference changes.
  const configRef = useRef(config);
  configRef.current = config;
  const [mode, setMode] = useState<AgentMode>("auto");
  const [messages, setMessages] = useState<ChatMessage[]>(() => initialMessages(initialConfig.workspace, initialConfig.model.name, initialConfig.planning, initialConfig.kev?.mode, initialConfig.sandbox?.allowOutsideWorkspace === true));
  const [input, setInput] = useState("");
  const [commandIndex, setCommandIndex] = useState(0);
  const [running, setRunning] = useState(false);
  // Mirrors the computer session this terminal opened; the tool itself re-reads
  // the stop flag, so this is only what the header and /computer report.
  const [computerOn, setComputerOn] = useState(() => computerControl({ home: initialConfig.home, workspace: initialConfig.workspace }).enabled);
  const [showPlan, setShowPlan] = useState(true);
  // Reads/searches start collapsed; edits always retain their inline diffs.
  const [showDetails, setShowDetails] = useState(false);
  // 极简模式 (`/concise`): the transcript keeps the question and the final
  // answer, while tool calls and notes still flash past in the live status line.
  const [concise, setConcise] = useState(initialConfig.concise);
  // `app` (default) owns the mouse, including right clicks. `native` leaves
  // every button, selection, context menu and the wheel to the terminal.
  const [mouseMode, setMouseMode] = useState<"native" | "app">(initialConfig.mouse);
  const [showMesh, setShowMesh] = useState(false);
  const [activeMode, setActiveMode] = useState<AgentMode>("auto");
  // One scroll position for the whole transcript, measured in lines from the
  // newest content: 0 is "live", larger values look further back.
  const scrollPosition = useRef({ offset: 0, total: 0, layout: "" });
  const [, refreshScroll] = useState(0);
  const setScrollOffset = useCallback((offset: number) => {
    if (scrollPosition.current.offset === offset) return;
    scrollPosition.current.offset = offset;
    refreshScroll(value => value + 1);
  }, []);
  const transcriptNode = useRef<DOMElement | null>(null);
  const [transcriptSize, setTranscriptSize] = useState({ width: 0, height: 0 });
  // Layout effect, not effect: the measured viewport is applied before Ink
  // writes the frame, so the first paint is already the settled layout instead
  // of flashing the pre-measurement guess.
  useLayoutEffect(() => {
    if (!transcriptNode.current) return;
    const size = measureElement(transcriptNode.current);
    if (transcriptSize.width !== size.width || transcriptSize.height !== size.height) setTranscriptSize(size);
  });
  const [status, setStatus] = useState("");
  const [draft, setDraft] = useState("");
  // Streaming text arrives one token at a time, and every state write re-renders
  // and re-lays-out the whole visible transcript (~11 ms for a screenful). At
  // 50 tokens/s that saturates the event loop and makes the session feel slow,
  // so deltas accumulate and flush on a timer instead. A frame every 80 ms is
  // still smoother than the eye needs, and it cuts renders by roughly an order
  // of magnitude. Tool boundaries flush immediately so nothing feels deferred.
  const draftRef = useRef("");
  const draftTimerRef = useRef<NodeJS.Timeout | null>(null);
  const flushDraft = useCallback((): void => {
    if (draftTimerRef.current) { clearTimeout(draftTimerRef.current); draftTimerRef.current = null; }
    setDraft((current) => (current === draftRef.current ? current : draftRef.current));
  }, []);
  const appendDraft = useCallback((text: string): void => {
    draftRef.current += text;
    if (draftTimerRef.current) return;
    draftTimerRef.current = setTimeout(() => { draftTimerRef.current = null; flushDraft(); }, 80);
    draftTimerRef.current.unref?.();
  }, [flushDraft]);
  const resetDraft = useCallback((): void => {
    draftRef.current = "";
    flushDraft();
  }, [flushDraft]);
  useEffect(() => () => { if (draftTimerRef.current) clearTimeout(draftTimerRef.current); }, []);
  const [thinkingDraft, setThinkingDraft] = useState("");
  // Reasoning is shown live on one line but never enters the transcript, so a
  // session stays a clean record of the work rather than of the model's
  // internal monologue. Updates are coalesced; a reasoning model emits these
  // far faster than a terminal needs to redraw.
  const [thinkingLine, setThinkingLine] = useState("");
  const [thinkingChars, setThinkingChars] = useState(0);
  const thinkingRawRef = useRef("");
  const thinkingTimerRef = useRef<NodeJS.Timeout | null>(null);
  const flushThinking = useCallback((): void => {
    if (thinkingTimerRef.current) { clearTimeout(thinkingTimerRef.current); thinkingTimerRef.current = null; }
    const text = currentStreamLine(thinkingRawRef.current);
    setThinkingLine((current) => (current === text ? current : text));
    setThinkingChars((current) => (current === thinkingRawRef.current.length ? current : thinkingRawRef.current.length));
  }, []);
  const appendThinking = useCallback((text: string): void => {
    // Bound the buffer: only the newest line matters for display.
    thinkingRawRef.current = (thinkingRawRef.current + text).slice(-4000);
    if (thinkingTimerRef.current) return;
    thinkingTimerRef.current = setTimeout(() => { thinkingTimerRef.current = null; flushThinking(); }, 120);
    thinkingTimerRef.current.unref?.();
  }, [flushThinking]);
  const resetThinking = useCallback((): void => {
    thinkingRawRef.current = "";
    if (thinkingTimerRef.current) { clearTimeout(thinkingTimerRef.current); thinkingTimerRef.current = null; }
    setThinkingLine("");
    setThinkingChars(0);
  }, []);
  useEffect(() => () => { if (thinkingTimerRef.current) clearTimeout(thinkingTimerRef.current); }, []);
  const [executionLog, setExecutionLog] = useState<ToolTrace[]>([]);
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [, setThinkingTick] = useState(0);
  const thinkingStartedRef = useRef<number | null>(null);
  const thinkingFragmentsRef = useRef(0);
  // Live position in the agent loop, so the working line can say *what* it is
  // waiting for instead of only that something is running.
  const [livePhase, setLivePhase] = useState<LivePhase | null>(null);
  const [callIndex, setCallIndex] = useState(0);
  // Wall-clock of the last output of any kind. Held in a ref to keep the
  // per-token path free of another state write; the one-second tick renders it.
  const lastOutputRef = useRef(0);
  const [notice, setNotice] = useState("Describe a goal, ask a question, or type / for commands.");
  useEffect(() => {
    let mounted = true;
    void beginComputerAtStartup(initialConfig.home, initialConfig.workspace, initialConfig.computerEnabled ?? false)
      .then(enabled => { if (mounted) setComputerOn(enabled); });
    return () => {
      mounted = false;
      void computerControl({ home: initialConfig.home, workspace: initialConfig.workspace }).clearActivity();
    };
  }, [initialConfig.home]);
  // Provider catalogs move faster than luban's releases: ask each configured
  // provider what it serves once per session. Cheap on repeat runs (the answer
  // is cached for six hours) and silent when a provider is offline.
  useEffect(() => {
    startModelCatalogRefresh(initialConfig);
  }, [initialConfig]);
  /** An interrupt is also a withdrawal: the flag makes the next action refuse. */
  const stopComputerControl = useCallback((): void => {
    const control = computerControl({ home: config.home, workspace: config.workspace });
    if (!control.enabled) return;
    void control.requestStop();
    setComputerOn(false);
    setNotice(ui`已中止电脑操控 · /computer on 重新开启`);
  }, [config.home, config.workspace]);
  const [relayNotice, setRelayNotice] = useState("");
  const [runOutcome, setRunOutcome] = useState<RunOutcome | null>(null);
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [localQuestion, setQuestionRequest] = useState<QuestionRequest | null>(null);
  const [questionDraft, setQuestionDraft] = useState("");
  const questionOptionNodesRef = useRef<Array<LayoutNode | null>>([]);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const dialogInput = useRef<DialogInput | null>(null);
  const statusAbortRef = useRef<AbortController | null>(null);
  const codexResetBusyRef = useRef(false);
  useEffect(() => () => { statusAbortRef.current?.abort(); }, []);
  const [dialogQuery, setDialogQuery] = useState("");
  const modelProviders = useMemo(() => {
    const counts = new Map<string, number>();
    for (const model of config.models) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
    return [...counts].map(([provider, count]) => ({ key: provider, title: provider,
      detail: ui`${count} 个模型 · ${provider === "codex" ? "ChatGPT 登录" : config.models.some(model => model.provider === provider && model.apiKey) ? "已有凭据" : "未配置 / 本地免密"}` }));
  }, [config.models]);
  const openModels = () => {
    // The Codex CLI refreshes its model cache while luban runs, and the startup
    // refresh may have finished since; re-read both so a newly released model
    // shows up without restarting the process.
    const models = refreshModelCatalogModels(config);
    if (models !== config.models) {
      setConfig({ ...config, models, model: models.find(model => model.id === config.model.id) ?? config.model });
    }
    setDialogQuery("");
    setDialog({ type: "model-providers", index: Math.max(0, modelProviders.findIndex(item => item.key === config.model.provider)) });
  };
  /** Counts palette swaps: the colors live outside React, so a change needs a frame. */
  const [themeRevision, setThemeRevision] = useState(0);
  /** Theme that was active when the picker opened, so Esc can put it back. */
  const themeDialogOriginRef = useRef<string | null>(null);
  /**
   * Row the picker is on, mirrored outside React state. Holding an arrow key
   * delivers several escapes in one stdin chunk, and each of those handlers
   * would otherwise read the same stale `dialog.index` and collapse the whole
   * burst into a single step.
   */
  const themeDialogIndexRef = useRef(0);
  /**
   * Counts session renames. The title lives on the session record rather than in
   * React state, so writing a model-written name needs a frame to show it.
   */
  const [, setSessionTitleRevision] = useState(0);
  /** Sessions already sent to the naming call, so a failing model is not retried per turn. */
  const namedSessionsRef = useRef(new Set<string>());
  const titleAbortRef = useRef<AbortController | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  // In app mode, a drag highlights text and copies on release. Shift+drag
  // still falls through to the terminal's own selection.
  const [selection, setSelection] = useState<TranscriptSelection | null>(null);
  const selectionRef = useRef<TranscriptSelection | null>(null);
  const selectionAnchorRef = useRef<SelectionPoint | null>(null);
  const selectionRowsRef = useRef<{ first: number; visible: number; lines: TranscriptLine[] }>({ first: 0, visible: 0, lines: [] });
  // URL under the press: a drag copies, a click on a link opens it.
  const linkPressRef = useRef<string | null>(null);
  // Read-only dialog rows, measured one by one. A press is matched to the row
  // it landed on instead of a shared box that also holds a border and padding.
  const infoLineNodesRef = useRef(new Map<number, LayoutNode>());
  const infoDialogLinesRef = useRef<string[]>([]);
  const measureInfoLine = (index: number, node: unknown): void => {
    if (node) infoLineNodesRef.current.set(index, node as LayoutNode);
    else infoLineNodesRef.current.delete(index);
  };
  const [inputHistory, setInputHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const draftBackupRef = useRef("");
  // Text removed by an idle Esc, kept so the next Esc can put it back.
  const clearedDraftRef = useRef("");
  // Live snapshot of the stream geometry. Assigning it during render keeps one
  // long-lived stdin listener: re-subscribing on every streamed line would
  // churn, and a closed-over value would freeze mid-run counts.
  const streamMetricsRef = useRef({ totalLines: 0, viewport: 24 });
  // Where the scrollbar column sits on screen, so a press can be hit-tested
  // against the track rather than guessed from layout constants.
  const barNodeRef = useRef<LayoutNode | null>(null);
  const barGeometryRef = useRef({ x: 0, top: 0 });
  const dragRef = useRef<{ startY: number; startOffset: number; moved: boolean } | null>(null);
  // Where the composer's text sits on screen, so a click inside it can be
  // turned into a caret offset instead of a stray character.
  const inputNodeRef = useRef<LayoutNode | null>(null);
  const inputPanelRef = useRef<DOMElement | null>(null);
  const questionFieldRef = useRef<LayoutNode | null>(null);
  const pasteRef = useRef<((text: string) => void) | null>(null);
  const { menu, open: openMenu, close: closeMenu, handleMouse: menuMouse, handleKey: menuKey } = useContextMenu();
  const jobQuestions = useJobQuestions(config.home, config.workspace, questions,
    !localQuestion && !approval && !dialog && !running && !input && !menu, setNotice);
  const questionRequest: QuestionRequest | undefined = localQuestion ?? (!approval && !dialog ? jobQuestions.request : undefined);
  const questionRequestRef = useRef(questionRequest);
  questionRequestRef.current = questionRequest;
  useLayoutEffect(() => { setQuestionDraft(""); }, [questionRequest]);
  const rightClickRef = useRef<(report: MouseReport, point: SelectionPoint | null) => void>(() => {});
  const [caretRequest, setCaretRequest] = useState<{ row: number; column: number; nonce: number } | null>(null);
  const caretNonceRef = useRef(0);
  // Terminals that ignore ?1006 report in the older X10/rxvt encodings, whose
  // payloads Ink hands to the composers as if they were typed. The guard drops
  // them there; it learns which encoding to expect from the raw bytes here.
  const mouseGuardRef = useRef(createMouseInputGuard());
  const copyText = useCallback(async (text: string, kind: "selection" | "answer" | "menu") => {
    try { stdout.write(osc52CopySequence(text)); } catch { /* try the system helper below */ }
    setNotice(ui`已发送 OSC52 复制 · 正在写入系统剪贴板…`);
    if (await writeSystemClipboard(text)) {
      setNotice(kind === "selection" ? ui`已复制选中内容 · Ctrl+V 粘贴` : ui`已复制到系统剪贴板 · Ctrl+V 粘贴`);
      return;
    }
    // Preserve the existing drag and /copy backups. A right click must never
    // write an unsent draft, a URL or arbitrary console text to disk.
    if (kind === "menu") {
      setNotice(ui`已发送 OSC52 · 无系统剪贴板工具，若复制未生效请用 Shift+拖选或 /mouse native`);
      return;
    }
    try {
      const path = join(config.home, kind === "selection" ? "last-selection.txt" : "last-copy.md");
      await mkdir(config.home, { recursive: true });
      await writeFile(path, text, "utf8");
      setNotice(ui`已发送 OSC52 · 未找到系统剪贴板工具，内容已另存 ${path}`);
    } catch (error) {
      setNotice(ui`已发送 OSC52 复制 · 文件备份失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, [stdout, config.home]);
  // Ctrl+C after a drag must not overwrite the selected text with the full answer.
  const copySelection = useCallback((selected: TranscriptSelection | null): boolean => {
    const text = selected ? selectedTranscriptText(selectionRowsRef.current.lines, selected) : "";
    if (!text) return false;
    void copyText(text, "selection");
    return true;
  }, [copyText]);
  const applyScroll = useCallback((direction: "up" | "down", lines: number) => {
    const delta = Math.max(1, Math.trunc(lines) || 1);
    // The layout is stable during a scroll: the wheel never toggles details, so
    // one notch always moves the same number of rows.
    setScrollOffset(Math.max(0, scrollPosition.current.offset + (direction === "up" ? delta : -delta)));
  }, [setScrollOffset]);
  useEffect(() => {
    const inputStream = stdin;
    const outputStream = stdout;
    // `app` (the default) turns reporting on: a plain drag paints the
    // high-contrast selection and copies on release, the wheel scrolls the
    // transcript, the scrollbar drags and links open on click. `native` never
    // asks for reports, so the terminal keeps drag-select, its own copy
    // shortcut and its wheel scrollback.
    if (mouseMode !== "app") return;
    outputStream.write("\x1b[?1000h\x1b[?1002h\x1b[?1006h");
    const selectionPoint = (report: MouseReport, clamp: boolean): SelectionPoint | null => {
      const { first, visible, lines } = selectionRowsRef.current;
      const rect = screenRect(transcriptNode.current);
      if (!rect || !visible) return null;
      const adjusted = clamp ? {
        ...report,
        x: Math.min(Math.max(report.x, rect.left + 1), rect.left + rect.width),
        y: Math.min(Math.max(report.y, rect.top + 1), rect.top + rect.height),
      } : report;
      const cell = cellIn(rect, adjusted);
      if (!cell) return null;
      const rowInPane = cell.row - Math.max(0, rect.height - visible);
      if (rowInPane < 0 && !clamp) return null;
      const row = first + Math.min(visible - 1, Math.max(0, rowInPane));
      return { row, column: Math.min(Math.max(0, cell.column), displayWidth(lines[row]?.text ?? "")) };
    };
    // The URL drawn at one cell of the transcript, resolved through the same
    // physical rows the selection copies from.
    const urlAt = (point: SelectionPoint | null): string | null =>
      point ? findUrlAt(selectionRowsRef.current.lines[point.row]?.text ?? "", point.column) : null;
    const openLink = (url: string): void => {
      void openExternal(url).then((opened) => setNotice(opened
        ? `已在浏览器打开 ${oneLine(url, 70)}`
        : ui`无法打开链接 ${oneLine(url, 70)} · 请复制到浏览器`));
    };
    // A click is a press and a release on the same link; a drag that collected
    // text never opens anything.
    const openClickLink = (point: SelectionPoint | null): void => {
      const url = clickTarget(linkPressRef.current, urlAt(point));
      if (url) openLink(url);
    };
    // Dialog rows are one row tall each, so the press row picks the row and the
    // column inside that row picks the link.
    const dialogUrlAt = (report: MouseReport): string | null => {
      for (const [index, node] of infoLineNodesRef.current) {
        const position = absolutePosition(node);
        if (!position || report.y - 1 !== position.top) continue;
        const url = findUrlAt(infoDialogLinesRef.current[index] ?? "", report.x - 1 - position.left);
        if (url) return url;
      }
      return null;
    };
    const onData = (chunk: Buffer) => {
      let up = 0;
      let down = 0;
      // Every encoding, parsed from the raw bytes: a terminal that ignores
      // ?1006 answers with X10/rxvt reports whose coordinates are not text.
      for (const report of parseMouseReports(chunk)) {
        mouseGuardRef.current.observe(report);
        if (isRightPress(report)) {
          // Cancel any unfinished pointer gesture, not the completed selection.
          dragRef.current = null;
          selectionAnchorRef.current = null;
          linkPressRef.current = null;
          rightClickRef.current(report, selectionPoint(report, false));
          continue;
        }
        if (menuMouse(report)) continue;

        if (isWheel(report)) { // bit 6 marks a wheel report, low bits give direction
          if (report.code === MOUSE_WHEEL_UP) up += 1;
          else if (report.code === MOUSE_WHEEL_DOWN) down += 1;
          continue;
        }

        const { x, y } = report;
        if (isMotion(report)) { // bit 5 is set while a button is held
          if (selectionAnchorRef.current) {
            const focus = selectionPoint(report, true);
            if (focus) {
              const next = { anchor: selectionAnchorRef.current, focus };
              selectionRef.current = next;
              setSelection(next);
            }
            continue;
          }
          const drag = dragRef.current;
          if (!drag) continue;
          const { totalLines, viewport } = streamMetricsRef.current;
          const linesPerCell = Math.max(1, totalLines / Math.max(1, viewport));
          const max = Math.max(0, totalLines - viewport);
          const moved = Math.abs(y - drag.startY);
          if (moved) drag.moved = true;
          setScrollOffset(Math.min(max, Math.max(0, Math.round(drag.startOffset + (drag.startY - y) * linesPerCell))));
          continue;
        }

        if (report.released) { // a drag copied its selection; a click pages toward it
          if (selectionAnchorRef.current) {
            const focus = selectionPoint(report, true);
            const selected = focus ? { anchor: selectionAnchorRef.current, focus } : selectionRef.current;
            selectionAnchorRef.current = null;
            selectionRef.current = selected;
            setSelection(selected);
            if (!copySelection(selected)) openClickLink(focus);
            continue;
          }
          const drag = dragRef.current;
          dragRef.current = null;
          if (!drag || drag.moved) continue;
          const { top } = barGeometryRef.current;
          const { totalLines, viewport } = streamMetricsRef.current;
          const bar = listWindow(totalLines, viewport, drag.startOffset);
          const thumb = scrollbarThumb(bar, Math.max(1, viewport));
          if (!thumb) continue;
          const thumbTop = top + thumb.start + 1;
          if (y < thumbTop) applyScroll("up", viewport);
          else if (y >= thumbTop + thumb.size) applyScroll("down", viewport);
          continue;
        }

        if (!isLeftPress(report)) continue;

        // A press on a link inside a read-only dialog opens it: with mouse
        // reporting on, the terminal no longer handles clicks itself.
        const dialogUrl = dialogUrlAt(report);
        if (dialogUrl) { linkPressRef.current = null; openLink(dialogUrl); continue; }

        linkPressRef.current = null;

        const request = questionRequestRef.current;
        if (request) {
          const optionIndex = questionOptionNodesRef.current.findIndex((node) => cellIn(screenRect(node), report) !== null);
          if (optionIndex >= 0 && optionIndex < request.question.options.length) {
            request.resolve(request.question.options[optionIndex]!.label);
            continue;
          }
        }

        // A left press inside the track starts a scrollbar drag. Movement is
        // applied relatively, so the content follows the pointer without the
        // thumb jumping to wherever the press landed.
        const geometry = barGeometryRef.current;
        const { totalLines, viewport } = streamMetricsRef.current;
        const inTrack = Math.abs(x - geometry.x) <= 1 && y >= geometry.top + 1 && y <= geometry.top + viewport;
        if (inTrack) {
          dragRef.current = { startY: y, startOffset: scrollPosition.current.offset, moved: false };
          continue;
        }

        // A press inside the composer puts the caret where the pointer is.
        const cell = cellIn(screenRect(inputNodeRef.current), report);
        if (cell) { setCaretRequest({ ...cell, nonce: (caretNonceRef.current += 1) }); continue; }

        // Anywhere else in the transcript starts a selection.
        const anchor = selectionPoint(report, false);
        selectionAnchorRef.current = anchor;
        linkPressRef.current = urlAt(anchor);
        selectionRef.current = anchor ? { anchor, focus: anchor } : null;
        setSelection(selectionRef.current);
      }
      if (!up && !down) return;
      // The wheel only walks the transcript: expanding execution details is
      // `/details`' job, and a scroll must never reflow the log under the
      // reader's hands.
      // A trackpad or a fast wheel delivers several reports per read, so count
      // the notches and apply one clamped step instead of N independent jumps.
      if (up !== down) applyScroll(up > down ? "up" : "down", Math.abs(up - down) * WHEEL_ROWS);
    };
    inputStream.on("data", onData);
    return () => { inputStream.off("data", onData); outputStream.write("\x1b[?1000l\x1b[?1002l\x1b[?1006l"); };
  }, [stdin, stdout, applyScroll, copySelection, mouseMode, menuMouse]);
  useEffect(() => {
    let cancelled = false;
    void globFiles(["**/*"], { cwd: config.workspace, onlyFiles: true, dot: false,
      ignore: ["**/.git/**", "**/node_modules/**", "**/.luban/**", "**/dist/**", "**/target/**"] })
      .then((files) => { if (!cancelled) setWorkspaceFiles(files.slice(0, 4000)); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [config.workspace]);
  const [diff, setDiff] = useState<Awaited<ReturnType<typeof workspaceDiff>> | null>(null);
  const [usage, setUsage] = useState({ input: 0, output: 0, cached: 0, reasoning: 0 });
  const [meshChats, setMeshChats] = useState<MeshChatMessage[]>([]);
  const [meshRows, setMeshRows] = useState<Array<{ job: MeshJob; lastLog: string }>>([]);
  const [, setMeshRevision] = useState(0);
  const announcedMeshJobs = useRef(new Set<string>());
  // Jobs submitted through this node's web/phone API are not inbound mesh
  // traffic, but the terminal is where their progress is actually watched.
  const announcedLocalJobs = useRef(new Set<string>());
  const lastJobLogUpdateRef = useRef(0);
  // Every remote job's structured stream, kept in arrival order. The terminal
  // renders the same tool rows, edit records and notes for these as for a local
  // run; before this they were streamed to the node and dropped on the floor.
  const meshStreamsRef = useRef(new Map<string, JobStreamRecord[]>());
  const [meshStreamRevision, setMeshStreamRevision] = useState(0);
  const lastJobEventUpdateRef = useRef(0);
  const jobEventRefreshRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [focusedJobId, setFocusedJobId] = useState<string | null>(null);
  const focusedJobIdRef = useRef<string | null>(null);
  // Job status by id, updated synchronously with the events that carry it, so
  // the auto-focus decision does not depend on a render having happened yet.
  const meshStatusRef = useRef(new Map<string, string>());
  const store = useMemo(() => new SessionStore(config.home, sharedHistory(config.history, config.home)), [config.home]);
  const [initialRunner] = useState(() => new AgentRunner(initialConfig, undefined, mesh, 0, { fleet }));
  const runnerRef = useRef(initialRunner);
  const runnerGrant = useRef<string | undefined>(undefined);
  // create() fingerprints the entire transcript. A useRef argument would run
  // on every keypress, scroll and stream update, even after resuming a session.
  const [sessionRef] = useState(() => ({
    current: store.create(config.project, config.workspace, mode, config.model.id, messages),
  }));
  const chat = sessionRef.current.webMode === "chat";
  const displayMode = chat ? "chat" : mode;
  const [pendingInputs, setPendingInputs] = useState<PendingInput[]>([]);
  const composerActive = !dialog && !approval && !questionRequest;
  // A new view or prompt must not inherit commands for the previous one.
  useLayoutEffect(closeMenu, [closeMenu, mouseMode, terminalSize, composerActive, questionRequest,
    sessionRef.current.id, showMesh, focusedJobId, input, questionDraft]);
  useLayoutEffect(() => {
    selectionAnchorRef.current = null;
    selectionRef.current = null;
    setSelection(null);
  }, [sessionRef.current.id, showMesh, focusedJobId, mouseMode]);
  const abortRef = useRef<AbortController | null>(null);
  const startedRef = useRef(false);
  // A mid-run /models or /permissions swap must not abort the active run, so
  // the previous runner is retired and reaped only once the run has ended.
  const runningRef = useRef(false);
  const switchingWorkspace = useRef(false);
  const retiredRunnersRef = useRef<AgentRunner[]>([]);
  const detachedQueriesRef = useRef(new Set<AbortController>());
  // Steer/queue admission binds to the inbox directly, so a runner swap
  // mid-run keeps accepting input for the task that is actually executing.
  const inboxRef = useRef<AgentInbox | null>(null);

  const [remoteSession, setRemoteSession] = useState<LiveSessionSnapshot | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sync = (eventsOnly = false) => {
      if (timer) { clearTimeout(timer); timer = undefined; }
      // Local deltas already have a draft timer. Reading our own publication
      // back would structuredClone the entire session for every token.
      if (runningRef.current) return;
      const current = sessionRef.current;
      if (!liveSessions.status(config.home, current.project, current.id)?.jobId) { setRemoteSession(null); return; }
      const snapshot = liveSessions.get(config.home, current.project, current.id);
      if (!snapshot) return;
      setRemoteSession(snapshot);
      // Only checkpoints, starts and finishes change the saved messages.
      if (eventsOnly) return;
      titleAbortRef.current?.abort(new Error("remote session update"));
      sessionRef.current = snapshot.session;
      if (current.mode !== snapshot.session.mode || current.webMode !== snapshot.session.webMode || current.preset !== snapshot.session.preset) {
        showSessionMode(snapshot.session);
        swapRunner(configRef.current);
      }
      setMessages(snapshot.session.messages);
      setExecutionLog(toolHistory(snapshot.session.messages, snapshot.session.edits));
      setPendingInputs([...(snapshot.session.pendingInputs ?? [])]);
      setRunOutcome(null);
      setActivity([]);
    };
    sync();
    const unsubscribe = liveSessions.subscribe((home, project, id, kind) => {
      const current = sessionRef.current;
      if (runningRef.current || home !== resolve(config.home) || project !== current.project || id !== current.id) return;
      if (kind === "delta" || kind === "thinking") {
        timer ??= setTimeout(() => {
          if (sessionRef.current.id === id && sessionRef.current.project === project) sync(true);
        }, 80);
      } else sync(kind !== undefined);
    });
    return () => { unsubscribe(); if (timer) clearTimeout(timer); };
  }, [config.home, sessionRef.current.id]);

  // A remote owner publishes the authoritative history, including after finish.
  useEffect(() => {
    liveSessions.publish(config.home, sessionRef.current);
  }, [config.home, messages, mode]);

  useEffect(() => () => {
    for (const query of detachedQueriesRef.current) query.abort(new Error("exited"));
    titleAbortRef.current?.abort(new Error("exited"));
    runnerRef.current.close();
    for (const retired of retiredRunnersRef.current) retired.close();
  }, []);

  useEffect(() => {
    runningRef.current = running;
    if (!running) {
      for (const retired of retiredRunnersRef.current) retired.close();
      retiredRunnersRef.current = [];
    }
  }, [running]);

  // Settings and provider changes must preserve the session's toolset.
  const swapRunner = (settings: LubanConfig, grantId?: string) => {
    configRef.current = settings;
    const previous = runnerRef.current;
    runnerRef.current = new AgentRunner(settings, undefined, mesh, 0, {
      ...sessionProfile(sessionRef.current).options, fleet,
      allowAllCommands: grantId ? () => readPersonalPermissions(settings.home).terminalCommandGrantId === grantId : false,
    });
    runnerGrant.current = grantId;
    if (runningRef.current) retiredRunnersRef.current.push(previous);
    else previous.close();
  };

  const showSessionMode = (record: SessionRecord) => {
    const { mode } = sessionProfile(record);
    setMode(mode);
    setActiveMode(mode);
  };

  const switchMode = (next: AgentMode) => {
    const record = sessionRef.current;
    const wasChat = record.webMode === "chat";
    if (wasChat && runningRef.current) { setNotice("请等待聊天结束后再切换工作区模式。"); return; }
    record.mode = next;
    delete record.webMode;
    if (wasChat) swapRunner(configRef.current);
    showSessionMode(record);
    if (!runningRef.current) void store.save(record).catch(() => setNotice("模式已切换，但未能保存到会话。"));
    setNotice(`Mode switched to ${next.toUpperCase()}`);
  };

  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => setThinkingTick((value) => value + 1), 1_000);
    return () => clearInterval(timer);
  }, [running]);

  const save = async (nextMessages = sessionRef.current.messages) => {
    const record = sessionRef.current;
    if (!runningRef.current && liveSessions.status(config.home, record.project, record.id)?.running) return;
    record.messages = nextMessages;
    record.model = runnerRef.current.config.model.id;
    liveSessions.publish(config.home, record);
    await store.save(record);
    liveSessions.publish(config.home, record);
  };

  /**
   * Give the session a name once there is an exchange to name it after.
   *
   * The title starts as the first line of the opening user message, which is a
   * poor label for the sessions that need one most — "继续", a pasted stack
   * trace, or a one-word question. So after the first run the model is asked for
   * a name, and the record is marked as model-titled so the next save does not
   * put the raw first line back.
   *
   * Fire-and-forget: naming must never delay or fail a run. A model that cannot
   * be reached, or that answers with something that is not a title, leaves the
   * derived title in place, and the session is not asked again (a provider that
   * is down should not be charged one call per turn for the rest of the day).
   */
  const nameSession = () => {
    const record = sessionRef.current;
    if (record.titleSource === "model") return;
    if (namedSessionsRef.current.has(record.id)) return;
    namedSessionsRef.current.add(record.id);
    titleAbortRef.current?.abort(new Error("superseded"));
    const controller = new AbortController();
    titleAbortRef.current = controller;
    void runnerRef.current.suggestTitle(record.messages, controller.signal).then(async (suggestion) => {
      if (!suggestion) return;
      setUsage((current) => ({ ...current, input: current.input + suggestion.input, output: current.output + suggestion.output }));
      if (!suggestion.title) return;
      // The user may have opened another session while the call was in flight;
      // that rename belongs to the session it was written for, not to this one.
      if (controller.signal.aborted || sessionRef.current.id !== record.id) return;
      record.title = suggestion.title;
      record.titleSource = "model";
      setSessionTitleRevision((revision) => revision + 1);
      await save(record.messages);
    }).catch(() => undefined);
  };

  // Notes are stamped with the message count so the transcript can interleave
  // them where they happened; without that a retry notice would read as if it
  // belonged to the final answer.
  const addActivity = (entry: Omit<ActivityEntry, "at" | "after">) =>
    setActivity((current) => [...current, { ...entry, at: sessionRef.current.messages.length, after: sessionRef.current.messages.at(-1) }].slice(-60));

  /**
   * Pin the remote job whose detail the stream shows. Pinning is what lets a
   * reader keep watching one job while another arrives.
   */
  const focusJob = useCallback((id: string | null): void => {
    focusedJobIdRef.current = id;
    setFocusedJobId(id);
  }, []);

  const switchModel = (model: ModelRef) => {
    const nextConfig = { ...config, model, models: config.models.map((entry) => entry.id === model.id ? model : entry) };
    setConfig(nextConfig);
    swapRunner(nextConfig);
    sessionRef.current.model = model.id;
    void savePreferredModel(config.home, model.id, model.api === "codex" ? model.reasoningEffort ?? null : undefined)
      .catch(() => setNotice("模型已切换，但未能保存首选模型。"));
    setNotice(`Model switched to ${model.id}${model.reasoningEffort ? ui` · ${model.reasoningEffort}` : ""}`);
  };

  const restoreRunner = (record: SessionRecord) => {
    showSessionMode(record);
    // Resume and a quick SSH refresh can run back to back. Rebuild the runner,
    // but don't race two writes to the same preferences file for an unchanged model.
    const model = config.models.find(item => item.id === record.model);
    if (model && model.id !== config.model.id) switchModel(model);
    else swapRunner(config);
  };

  const newSession = (nextMode = mode) => {
    setShowMesh(false);
    setScrollOffset(0);
    const nextMessages = initialMessages(config.workspace, config.model.name, config.planning, config.kev?.mode, config.sandbox?.allowOutsideWorkspace === true);
    setMessages(nextMessages);
        setExecutionLog([]);
    resetDraft();
    setThinkingDraft("");
    setRunOutcome(null);
    setShowDetails(false);
    setPendingInputs([]);
    setInputHistory([]);
    setHistoryIndex(null);
    draftBackupRef.current = "";
    sessionRef.current = store.create(config.project, config.workspace, nextMode, config.model.id, nextMessages);
    swapRunner(config);
    setNotice("New session");
  };

  const syncPendingView = () => setPendingInputs([...(sessionRef.current.pendingInputs ?? [])]);
  const [mcpEntries, setMcpEntries] = useState<McpServerEntry[]>([]);
  // Probe results keyed by server name: "3 个工具" or the connection error.
  const [mcpProbe, setMcpProbe] = useState<Record<string, string>>({});
  // Deleting a server is the one destructive key, so it needs a second press.
  const [mcpConfirm, setMcpConfirm] = useState<string | null>(null);

  /**
   * Withdraw a message that has not reached the model yet.
   *
   * A fresh inbox is bound to `save()`, which persists the *current* transcript:
   * the running inbox captures the messages of the moment the run started, so
   * reusing it here could write that older snapshot back to disk.
   */
  const withdrawPending = async (id: string) => {
    const inbox = new AgentInbox(sessionRef.current, () => save());
    await inbox.withdraw(id);
    syncPendingView();
  };

  /**
   * Tuck the draft away without submitting it.
   *
   * Down arrow at the end of the box is the "clear this long input" key: the
   * text is appended to the input history before the composer empties, so Up
   * brings it back for editing and nothing has to be retyped from memory.
   */
  const dismissDraft = (): boolean => {
    if (!input.trim()) return false;
    // While the /command hint menu is open the arrows move its selection, and
    // clearing the draft underneath it would fight that.
    if (commandMatches(input).length || argumentMatches(input).length) return false;
    const history = pushInputHistory(historyFromSession(sessionRef.current), input);
    sessionRef.current.inputHistory = history;
    setInputHistory(history);
    void store.save(sessionRef.current).catch((error) => setNotice(`输入历史保存失败：${error instanceof Error ? error.message : String(error)}`));
    clearedDraftRef.current = input;
    setInput("");
    setHistoryIndex(null);
    setCommandIndex(0);
    setNotice(ui`已收起输入 · ↑ 可召回修改 · Esc 可恢复`);
    return true;
  };

  /**
   * MCP servers are read straight from the config files, not from the loaded
   * config: the panel has to know which file holds each entry so a toggle lands
   * in the file the user (or the CLI) actually wrote.
   */
  const mcpPaths = () => ({ home: config.home, workspace: config.workspace });
  const refreshMcp = (): void => setMcpEntries(mcpServerEntries(mcpPaths()));
  const openMcp = (): void => {
    let entries: McpServerEntry[];
    try { entries = mcpServerEntries(mcpPaths()); }
    catch { setNotice("无法安全读取 MCP 配置，请检查项目配置文件和目录。"); return; }
    setMcpEntries(entries);
    setMcpProbe({});
    setMcpConfirm(null);
    if (!entries.length) {
      setNotice(ui`没有配置 MCP 服务 · 用 luban mcp add <name> -- <命令> 添加`);
      return;
    }
    setDialog({ type: "mcp", index: 0 });
  };

  const copyLastToClipboard = async () => {
    const text = buildCopyText(messages, executionLog, pendingInputs, runOutcome?.text ?? "");
    if (!text.trim()) {
      setNotice("没有可复制的内容");
      return;
    }
    await copyText(text, "answer");
  };

  const pasteClipboard = async () => {
    const insert = pasteRef.current;
    if (!insert) return;
    const sessionId = sessionRef.current.id;
    const text = await readSystemClipboard();
    // Don't let a slow clipboard helper paste into a new question, history
    // entry or draft. Never send the clipboard through stdin or submit().
    if (pasteRef.current !== insert || sessionRef.current.id !== sessionId) return;
    if (text === null) {
      setNotice(ui`无法读取剪贴板 · 请用终端粘贴（${process.platform === "darwin" ? "⌘V" : "Ctrl+Shift+V"}）或 /mouse native`);
    } else if (!text) {
      setNotice("剪贴板里没有文本");
    } else {
      insert(stripVTControlCharacters(stripMouseReports(text)));
    }
  };

  const clearInput = () => {
    clearedDraftRef.current = input;
    setInput("");
    setHistoryIndex(null);
    setCommandIndex(0);
    setNotice(running ? ui`已清空输入 · 右键可恢复` : ui`已清空输入 · 再按 Esc 恢复`);
  };
  const restoreInput = () => {
    const restored = clearedDraftRef.current;
    clearedDraftRef.current = "";
    setInput(restored);
    setNotice(`已恢复输入：${oneLine(restored, 40)}`);
  };

  // Snapshot the clicked row and the selected text at press time, before a
  // streaming answer can scroll them out from underneath the menu.
  rightClickRef.current = (report, point) => {
    if (!composerActive && !questionRequest) return;
    const inInput = cellIn(screenRect(questionRequest ? questionFieldRef.current : inputPanelRef.current), report);
    const copyItem = (label: string, text: string): MenuItem => ({
      label, run: text ? () => void copyText(text, "menu") : undefined,
    });
    if (inInput) {
      const value = questionRequest ? questionDraft : input;
      openMenu(report, terminalSize, [
        { label: "粘贴", run: pasteClipboard },
        copyItem("复制输入", value),
        !questionRequest && !value && clearedDraftRef.current
          ? { label: "恢复输入", run: restoreInput }
          : { label: "清空输入", run: value ? (questionRequest ? () => setQuestionDraft("") : clearInput) : undefined },
      ]);
      return;
    }
    const { lines, first, visible } = selectionRowsRef.current;
    const selected = selectionRef.current ? selectedTranscriptText(lines, selectionRef.current) : "";
    const line = point ? lines[point.row]?.text ?? "" : "";
    const url = point && findUrlAt(line, point.column);
    const items = [copyItem("复制选中内容", selected)];
    if (url) items.push(copyItem("复制链接地址", url));
    items.push(copyItem("复制当前行", line));
    if (!showMesh) items.push(copyItem("复制上次回答", lastAssistantText(messages)));
    items.push(copyItem("复制可见输出", lines.slice(first, first + visible).map(row => row.text).join("\n")),
      { label: questionRequest ? "粘贴到答案" : "粘贴到输入框", run: pasteClipboard });
    openMenu(report, terminalSize, items);
  };

  const exportSession = async (arg: string) => {
    const sessionId = sessionRef.current.id;
    let dest = expandExportPath(arg, config.project, sessionId, config.workspace);
    try {
      if ((await stat(dest)).isDirectory()) dest = join(dest, defaultExportFilename(config.project, sessionId));
    } catch { /* missing path: treat as the destination file */ }
    const record = sessionRef.current;
    const markdown = buildSessionMarkdown(record.messages, {
      project: config.project,
      workspace: config.workspace,
      nodeName: config.mesh.nodeName,
      modelId: config.model.id,
      mode: chat ? "chat" : activeMode,
      running,
      sessionId,
    }, {
      pending: pendingInputs,
      edits: record.edits ?? [],
      ...(taskPlan ? { plan: taskPlan } : {}),
      verifications,
      planVerified: verificationStatus.verified,
    });
    try {
      await writePrivateFile(dest, redactSecrets(markdown, configuredSecrets(config)));
      const totals = summarizeEdits(collectExportedEdits(record.messages, record.edits ?? []));
      const changes = totals.files ? ui` · ${totals.files} 个文件 +${totals.added} −${totals.removed}` : "";
      setNotice(ui`已导出 ${record.messages.length} 条消息${changes} → ${dest}`);
    } catch (error) {
      setNotice(`导出失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const handleEvent = (event: AgentEvent) => {
    const streamEvent = toJobStreamEvent(event);
    const record = sessionRef.current;
    // At these boundaries previous output is already in the durable transcript.
    // An accepted follow-up line lands in the checkpointed messages, so it must
    // not also be appended as an event or a phone reading the live snapshot
    // shows the same sentence twice.
    if (event.type === "model-call" || event.type === "input") liveSessions.checkpoint(config.home, record);
    if (streamEvent && streamEvent.kind !== "input") liveSessions.append(config.home, record.project, record.id, streamEvent);
    if (event.type === "input") {
      resetDraft(); setThinkingDraft("");
      setMessages([...sessionRef.current.messages]);
      syncPendingView();
      setNotice(`已接收补充指令: ${oneLine(event.text)}`);
    }
    if (event.type === "status") {
      // Progress labels feed the working line only. Recording them made a
      // 56-step run stack 55 identical "Reviewing tool results" notes, and the
      // 60-entry window they filled is the one that has to hold the retry,
      // compaction and outcome notes a reader actually needs.
      if (event.progress) setStatus(event.text);
      else addActivity({ id: `status-${Date.now()}`, text: event.text, tone: "accent" });
    }
    if (event.type === "model-call") {
      // A new round trip: reasoning from the previous one is stale, and the
      // silence counter restarts from the moment the request went out.
      resetThinking();
      setStatus("");
      lastOutputRef.current = Date.now();
      setCallIndex(event.index);
      setLivePhase({ kind: "waiting", detail: "", since: lastOutputRef.current });
    }
    if (event.type === "delta") {
      setThinkingDraft("");
      appendDraft(event.text);
      if (event.text) {
        lastOutputRef.current = Date.now();
        setLivePhase((current) => current?.kind === "responding" ? current : { kind: "responding", detail: "", since: Date.now() });
      }
    }
    if (event.type === "thinking-delta") {
      thinkingFragmentsRef.current += 1;
      appendThinking(event.text);
      if (event.text) {
        lastOutputRef.current = Date.now();
        setLivePhase((current) => current?.kind === "reasoning" ? current : { kind: "reasoning", detail: "", since: Date.now() });
      }
    }
    // Reasoning finished for this round trip. Keep its text as the fallback for
    // the answer that follows, but move the phase on: a bare "N 段推理" counter
    // that outlived the reasoning is exactly what made a stalled run unreadable.
    if (event.type === "thought") {
      resetDraft();
      setThinkingDraft("");
      lastOutputRef.current = Date.now();
      setLivePhase({ kind: "responding", detail: "", since: Date.now() });
    }
    if (event.type === "usage") setUsage((current) => ({ input: current.input + event.input, output: current.output + event.output,
      cached: current.cached + (event.cached ?? 0), reasoning: current.reasoning + (event.reasoning ?? 0) }));
    if (event.type === "error") {
      setStatus("");
      addActivity({ id: `error-${Date.now()}`, text: event.text, tone: "red" });
    }
    if (event.type === "tool-start") {
      resetDraft();
      setThinkingDraft("");
      const detail = summarizeToolArgs(event.name, event.args);
      lastOutputRef.current = Date.now();
      // Tools are the other long, silent stretch of a run — name the command
      // rather than leaving the line on "等待模型响应".
      setLivePhase((current) => current?.kind === "tool"
        ? { ...current, detail }
        : { kind: "tool", detail, since: Date.now() });
      const trace: ToolTrace = {
        id: event.id,
        name: event.name,
        detail: summarizeToolArgs(event.name, event.args),
        status: "running",
      };
            setExecutionLog((current) => [...current, trace]);
      // The agent appends the assistant tool-call message before running the
      // tool, so republishing the session array is what makes the transcript
      // grow live instead of only appearing once the whole run finishes.
      setMessages([...sessionRef.current.messages]);
    }
    if (event.type === "tool-end") {
      const finished = {
        status: event.ok ? "done" as const : "failed" as const,
        elapsedMs: event.elapsedMs,
        preview: event.preview,
        editPreview: event.editPreview,
      };
      setExecutionLog((current) => current.map((trace) => trace.id === event.id ? { ...trace, ...finished } : trace));
      setMessages([...sessionRef.current.messages]);
      lastOutputRef.current = Date.now();
      // The loop goes back for the next round trip; "model-call" confirms it.
      setLivePhase((current) => current?.kind === "tool" ? { kind: "waiting", detail: ui`正在准备下一步…`, since: Date.now() } : current);
      // The inline execution record already contains status, output and edits.
      // Do not duplicate it as notices or pull a reader away from older rows.
    }
  };

  const approveTool = (tool: ToolDefinition, args: Record<string, unknown>, localOnly = false): Promise<Approval> => new Promise((resolveApproval) => {
    // Approvals and questions have their own panels. Opening either must not
    // expand the transcript under a reader scrolling through earlier output.
    // Same bridge as ask_user: a phone watching this session gets the prompt and
    // whichever side decides first closes the other.
    // Outside commands stay local. A phone cannot persist model consent.
    const published = localOnly || tool.approvalLocalOnly ? undefined
      : approvals?.open(sessionRef.current.id, tool.canRememberModel ? { ...tool, canRememberModel: false } : tool, args);
    void published?.decision.then(decision => finish(decision), () => undefined);
    function finish(decision: Approval): void {
      published?.close();
      setApproval(null);
      resolveApproval(decision);
    }
    setApproval({ tool, args, resolve: finish });
  });

  const askUser = (question: UserQuestion, signal: AbortSignal, localOnly = false): Promise<string> => new Promise((resolveQuestion, rejectQuestion) => {
    if (signal.aborted) { rejectQuestion(new Error("question aborted")); return; }
    setQuestionDraft("");
    // A phone watching this session sees the same question through the web
    // broker and can answer it; whichever side answers first closes the other,
    // so a terminal left unattended is not a dead end.
    const published = localOnly ? undefined : questions?.open(sessionRef.current.id, question, signal);
    // `answer` rejects when the terminal answers first; that is the normal path.
    void published?.answer.then(answer => finish(answer), () => undefined);
    const abort = () => { published?.close(); setQuestionRequest(null); rejectQuestion(new Error("question aborted")); };
    const finish = (answer: string) => {
      published?.close();
      signal.removeEventListener("abort", abort);
      setQuestionRequest(null);
      resolveQuestion(answer);
    };
    const reject = (error: Error) => {
      published?.close();
      signal.removeEventListener("abort", abort);
      setQuestionRequest(null);
      rejectQuestion(error);
    };
    signal.addEventListener("abort", abort, { once: true });
    setQuestionRequest({ question, resolve: finish, reject });
  });

  /**
   * Startup version check.
   *
   * One request off the critical path, then a question panel the user can
   * answer with 1/2/3. A failed check, a skipped version and the switch being
   * off all look the same from here: nothing happens. "升级" downloads into
   * `<home>/updates` and hands the swap to a detached script, so the running
   * terminal is never replaced underneath a live conversation.
   */
  useEffect(() => {
    const settings = configRef.current.updates;
    if (!settings.check || !startupCheckAllowed()) return;
    let cancelled = false;
    const offer = async () => {
      const check = await checkForUpdate({
        currentVersion: VERSION,
        kind: currentKind(),
        skippedVersion: settings.skippedVersion,
      });
      const artifact = check.artifact;
      if (cancelled || check.status !== "available" || !artifact) return;
      const version = artifact.version;
      const answer = await new Promise<string>((resolveChoice) => {
        setQuestionDraft("");
        setQuestionRequest({
          question: {
            question: `luban ${version} 可以升级（当前 ${VERSION}）：${shortNotes(artifact.notes) || artifact.file}`,
            options: [
              { label: "升级", description: "下载并安装，重启 luban 生效" },
              { label: "稍后", description: "这次先不升级" },
              { label: "不再提醒", description: `以后不再提 ${version}` },
            ],
          },
          resolve: (value) => { setQuestionRequest(null); resolveChoice(value); },
          reject: () => { setQuestionRequest(null); resolveChoice(""); },
        });
      });
      if (cancelled || !answer) return;
      if (answer === "不再提醒") {
        await saveUpdateSettings(configRef.current.home, { skippedVersion: version });
        setNotice(`不再提醒 ${version}；luban update install 仍可手动升级`);
        return;
      }
      if (answer !== "升级") return;
      try {
        let shown = -1;
        setNotice(ui`正在下载 luban ${version}…`);
        const archive = await downloadUpdate(artifact, {
          home: configRef.current.home,
          onProgress: (received, total) => {
            const percent = Math.floor((received / total) * 100);
            if (percent === shown || percent % 5 !== 0) return;
            shown = percent;
            setNotice(ui`正在下载 luban ${version}… ${percent}%`);
          },
        });
        const installed = await installUpdate(artifact, archive, { kind: currentKind(), home: configRef.current.home });
        setNotice(installed.restart === "relaunch"
          ? `已安装 luban ${version}，应用会自动重启`
          : `已安装 luban ${version}，退出后重新打开 luban 生效`);
      } catch (error) {
        setNotice(`升级失败：${error instanceof Error ? error.message : String(error)}`);
      }
    };
    void offer();
    return () => { cancelled = true; };
    // Deliberately once per process: a settings change applies to the next start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A Desktop window or another terminal may have changed the global rules.
  // Keep --yes and process-only approvals until the saved mode actually changes.
  const [startupMode] = useState(() => readPersonalPermissions(startupConfig.home).permissionMode);
  const savedMode = useRef(startupMode);
  const refreshToolPermissions = (mode: AgentMode) => {
    const current = configRef.current;
    const { permissionMode, permissions, sandbox, terminalCommandGrantId } = readPersonalPermissions(current.home, current.sandbox);
    const grantId = stdin.isTTY && stdout.isTTY && mode !== "ask" && sessionRef.current.webMode !== "chat"
      ? terminalCommandGrantId : undefined;
    if (runnerGrant.current === grantId && savedMode.current === permissionMode && isDeepStrictEqual(current.permissions, permissions)
      && isDeepStrictEqual(current.sandbox, sandbox)) return;
    const next = { ...current, permissions, sandbox,
      permissionMode: savedMode.current === permissionMode ? current.permissionMode : permissionMode };
    savedMode.current = permissionMode;
    setConfig(next);
    swapRunner(next, grantId);
  };

  const runPrompt = async (text: string, images: Array<{ path: string; mime: string }> = [], restore = text) => {
    const runMode = resolvedMode(sessionProfile(sessionRef.current).mode, text);
    refreshToolPermissions(runMode);
    // Pin both before save(): a mid-turn swap must not publish this turn's prompts.
    const runner = runnerRef.current, localOnly = Boolean(runnerGrant.current);
    setShowMesh(false);
    clearedDraftRef.current = "";
    const user: ChatMessage = { role: "user", content: text, ...(images.length ? { images } : {}) };
    const nextMessages = [...sessionRef.current.messages, user];
    setMessages(nextMessages);
    // Follow a new prompt, but don't pull a reader back down when it finishes.
    setScrollOffset(0);
    setActivity([]);
    resetDraft();
    setThinkingDraft("");
    setRunOutcome(null);
    setShowDetails(false);
    selectionAnchorRef.current = null;
    selectionRef.current = null;
    setSelection(null);
    thinkingStartedRef.current = Date.now();
    resetThinking();
    thinkingFragmentsRef.current = 0;
    lastOutputRef.current = Date.now();
    setCallIndex(0);
    setLivePhase({ kind: "waiting", detail: ui`正在准备请求…`, since: lastOutputRef.current });
    sessionRef.current.messages = nextMessages;
    liveSessions.start(config.home, sessionRef.current);
    runningRef.current = true;
    setRunning(true);
    setStatus(sessionRef.current.webMode === "chat" ? "Chat mode" : `${modeLabel(runMode)} mode`);
    setActiveMode(runMode);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await save(nextMessages);
      const inbox = new AgentInbox(sessionRef.current, () => save(nextMessages));
      inboxRef.current = inbox;
      const result = await runner.run(nextMessages, runMode, controller.signal, handleEvent,
        (tool, args) => approveTool(tool, args, localOnly), () => save(nextMessages), inbox,
        (question, signal) => askUser(question, signal, localOnly));
      sessionRef.current.performance = result.metrics;
      setMessages([...result.messages]);
      setExecutionLog((current) => toolHistory(result.messages, sessionRef.current.edits).map((entry) => ({
        ...entry,
        ...(current.find((item) => item.id === entry.id) ?? {}),
      })));
      resetDraft();
      setThinkingDraft("");
      // Truncated output pauses with the partial answer saved, exactly like a
      // step-budget pause, so the same "继续" resumes it.
      const paused = result.stopReason === "max_steps" || result.stopReason === "truncated" || result.stopReason === "goal_paused";
      const resumeCommand = result.stopReason === "goal_paused" ? "/goal" : "继续";
      setRunOutcome({
        status: result.ok ? "completed" : paused ? "paused" : "failed",
        text: result.text,
        ...(!result.ok && !paused ? { detail: `原因：${oneLine(result.stopReason === "loop" ? "检测到重复工具调用" : result.text, 180)}\n当前执行记录已保留；请检查原因后发送“继续”接着处理。` } : {}),
        steps: result.steps,
        modelCalls: result.modelCalls,
        elapsedMs: result.elapsedMs,
        metrics: result.metrics,
      });
      setNotice(result.ok
        ? `Completed in ${result.steps} step${result.steps === 1 ? "" : "s"}`
        : paused ? `已暂停（${result.steps} 步），发送“${resumeCommand}”恢复` : "Describe a goal, ask a question, or type / for commands.");
      addActivity({ id: `complete-${Date.now()}`, text: result.ok ? ui`完成 · ${result.steps} steps` : paused ? ui`已暂停 · ${result.steps} steps` : "任务结束", tone: result.ok ? "green" : paused ? "accent" : "red" });
      await save(result.messages);
      // The opening exchange now exists, so this is the first moment a name can
      // be written from it. Not awaited: the notice above must not wait on it.
      nameSession();
    } catch (error) {
      const message = controller.signal.aborted ? "Run cancelled" : (error instanceof Error ? error.message : String(error));
      let saved = true;
      try { await save(nextMessages); } catch { saved = false; }
      setNotice("Describe a goal, ask a question, or type / for commands.");
      setRunOutcome({
        status: controller.signal.aborted ? "cancelled" : "failed",
        text: message,
        ...(!controller.signal.aborted ? { detail: `原因：${isFreeQuotaError(error) ? "免费模型额度已用尽（HTTP 429 FreeUsageLimitError）" : isFreeTierError(error) ? "OpenCode Zen 拒绝了客户端请求格式（HTTP 403 FreeTierError）" : isUpstreamUnavailableError(error) ? "模型服务返回上游端点暂不可用（Endpoint is unavailable）" : isModelTimeoutError(error) ? "模型请求重试后仍超时" : oneLine(message, 180)}\n${isFreeQuotaError(error) ? "这是账号级额度，与 luban 客户端无关：OpenCode 自身的免费模型也会收到同样的拒绝。请订阅 OpenCode Go、在 Console 充值，或在 /models 切换到其他可用模型。\n" : isFreeTierError(error) ? "请检查自定义请求头是否覆盖了 Zen 客户端版本或会话标识；免费模型请求需要携带 read、bash 等编码工具。此错误不表示必须更换 API key 或使用 Console OAuth 登录。\n" : isUpstreamUnavailableError(error) ? "这条错误不能直接判定为额度耗尽；可稍后继续，或在 /models 切换模型。\n" : ""}${saved ? "当前执行记录已保留" : "当前执行记录未能保存"}；请检查原因后发送“继续”接着处理。` } : {}),
      });
      setMessages([...nextMessages]);
      resetDraft();
      setThinkingDraft("");
      if (controller.signal.aborted) {
        addActivity({ id: `cancel-${Date.now()}`, text: message, tone: "muted" });
        // Nothing was answered, so hand the instruction back to the composer:
        // retyping a paragraph just to fix one word is the wrong undo.
        setInput((current) => current.trim() ? current : restore);
        clearedDraftRef.current = restore;
        setNotice(ui`已中断 · 指令已放回输入框，修改后可直接重发`);
      }
    } finally {
      abortRef.current = null;
      inboxRef.current = null;
      setApproval(null);
      liveSessions.finish(config.home, sessionRef.current);
      runningRef.current = false;
      setRunning(false);
      thinkingStartedRef.current = null;
      setLivePhase(null);
      flushThinking();
      setStatus("");
      syncPendingView();
    }
  };

  const directShell = async (command: string) => {
    const record = sessionRef.current;
    const runMode = sessionProfile(record).mode;
    refreshToolPermissions(runMode);
    const user: ChatMessage = { role: "user", content: `!${command}` };
    setShowMesh(false);
    setScrollOffset(0);
    const next = [...record.messages, user];
    setMessages(next);
    setScrollOffset(0);
    sessionRef.current.messages = next;
    liveSessions.start(config.home, sessionRef.current);
    runningRef.current = true;
    setRunning(true);
    const shellTrace: ToolTrace = { id: "direct-shell", name: "bash", detail: command, status: "running" };
    
    setExecutionLog((current) => [...current, shellTrace]);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const output = await runnerRef.current.runDirectShell(command, runMode, controller.signal, approveTool);
      const finished = [...next, { role: "assistant", content: `\`\`\`text\n${output}\n\`\`\`` } as ChatMessage];
      setMessages(finished);
      
      setExecutionLog((current) => current.map((trace) => trace.id === "direct-shell" ? { ...trace, status: "done", preview: oneLine(output, 240) } : trace));
      await save(finished);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setNotice(message);
      
      setExecutionLog((current) => current.map((trace) => trace.id === "direct-shell" ? { ...trace, status: "failed", preview: message } : trace));
    } finally {
      abortRef.current = null;
      setApproval(null);
      liveSessions.finish(config.home, sessionRef.current);
      runningRef.current = false;
      setRunning(false);
    }
  };

  const runMeshAction = async (
    raw: string,
    label: string,
    detail: string,
    action: (signal: AbortSignal) => Promise<string>,
  ) => {
    const user: ChatMessage = { role: "user", content: raw };
    setShowMesh(false);
    setScrollOffset(0);
    const next = [...messages, user];
    const traceId = `mesh-${Date.now()}`;
    setMessages(next);
    setScrollOffset(0);
    sessionRef.current.messages = next;
    liveSessions.start(config.home, sessionRef.current);
    runningRef.current = true;
    setRunning(true);
    const meshTrace: ToolTrace = { id: traceId, name: label, detail, status: "running" };
    
    setExecutionLog((current) => [...current, meshTrace]);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await save(next);
      const output = await action(controller.signal);
      const finished = [...next, { role: "assistant", content: output || "Done." } as ChatMessage];
      setMessages(finished);
      setExecutionLog((current) => current.map((trace) => trace.id === traceId ? { ...trace, status: "done", preview: oneLine(output || "Done.", 240) } : trace));
      setNotice("Mesh command completed");
      await save(finished);
    } catch (error) {
      const message = controller.signal.aborted ? "Mesh command cancelled" : (error instanceof Error ? error.message : String(error));
      const finished = [...next, { role: "assistant", content: `Mesh error: ${message}` } as ChatMessage];
      setMessages(finished);
      setExecutionLog((current) => current.map((trace) => trace.id === traceId ? { ...trace, status: "failed", preview: message } : trace));
      setNotice(message);
      await save(finished);
    } finally {
      abortRef.current = null;
      liveSessions.finish(config.home, sessionRef.current);
      runningRef.current = false;
      setRunning(false);
    }
  };

  /** Mesh query answered while a run is active: it never flips `running`,
   * touches the transcript, or shares the run's abort controller. The result
   * opens in a dismissible info dialog instead. */
  const runDetachedMeshAction = async (
    raw: string,
    label: string,
    detail: string,
    action: (signal: AbortSignal) => Promise<string>,
  ) => {
    setNotice(ui`${label} · ${oneLine(detail, 40)} 查询中…`);
    const controller = new AbortController();
    detachedQueriesRef.current.add(controller);
    const traceId = `mesh-${Date.now()}`;
    setExecutionLog((current) => [...current, { id: traceId, name: label, detail, status: "running" as const }]);
    try {
      const output = await action(controller.signal);
      setDialog({ type: "info", index: 0, title: ui`${label} · ${oneLine(detail, 40)}`, content: output || "Done." });
      setNotice(`${label} completed`);
      setExecutionLog((current) => current.map((trace) => trace.id === traceId ? { ...trace, status: "done", preview: oneLine(output || "Done.", 240) } : trace));
    } catch (error) {
      const message = controller.signal.aborted ? "Mesh command cancelled" : (error instanceof Error ? error.message : String(error));
      setNotice(message);
      setExecutionLog((current) => current.map((trace) => trace.id === traceId ? { ...trace, status: "failed", preview: message } : trace));
    } finally {
      detachedQueriesRef.current.delete(controller);
    }
  };

  const requireMesh = (): MeshRuntime | undefined => {
    if (!mesh) setNotice("Native mesh is unavailable (disabled or failed to start); check the mesh ports in ~/.luban/config.json.");
    return mesh;
  };

  const openSessions = async () => {
    const entries = sessionChoices(await store.list(undefined, config.workspace), sessionRef.current.id);
    setSessions(entries);
    setDialogQuery("");
    if (!entries.length) setNotice("没有其他可恢复的会话（已隐藏当前会话和空会话）");
    else setDialog({ type: "sessions", index: 0 });
  };

  const submit = async (raw: string) => {
    if (switchingWorkspace.current) return;
    // Slash commands are case-insensitive: `/EXPORT` and `/Help` are the same
    // command as `/export` and `/help`. Every early branch below matched on the
    // raw line, so a stray capital fell through to the unknown-command branch
    // and silently did nothing. Canonicalize the command token once, here.
    const value = canonicalCommand(resolveCompletion(raw.trim(), commandIndex));
    if (!value) return;
    // A reply is not an instruction or a history edit in the active session.
    if (commandOf(value) === "/questions") {
      setInput("");
      jobQuestions.open(Number(argumentOf(value) || 1));
      return;
    }
    const remoteBusy = () => {
      const record = sessionRef.current;
      return !runningRef.current && (jobQuestions.waitingFor(record.id) || liveSessions.status(config.home, record.project, record.id)?.running);
    };
    if (remoteBusy()) { setNotice("当前会话正在远程执行；请等待完成后提交。"); return; }
    if (!running) {
      const previous = sessionRef.current;
      try {
        const latest = await store.refresh(previous);
        if (latest && sessionRef.current === previous && !runningRef.current) {
          titleAbortRef.current?.abort(new Error("session refreshed"));
          sessionRef.current = latest;
          setMessages(latest.messages);
          setExecutionLog(toolHistory(latest.messages, latest.edits));
          setPendingInputs([...(latest.pendingInputs ?? [])]);
          setInputHistory(historyFromSession(latest));
          setHistoryIndex(null);
          setRunOutcome(null);
          setActivity([]);
          restoreRunner(latest);
          setNotice("已载入另一终端保存的新进度");
        }
      } catch (error) {
        setNotice(`会话刷新失败，输入尚未提交：${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    if (remoteBusy()) { setNotice("当前会话正在远程执行；请等待完成后提交。"); return; }
    if (switchingWorkspace.current) return;
    if (commandOf(value) === "/workspace") {
      const argument = argumentOf(value);
      setInput("");
      if (!argument) { setNotice(`当前工作区：${config.workspace} · /workspace [--create] <目录>`); return; }
      if (running || runningRef.current || detachedQueriesRef.current.size) {
        setNotice("请等待当前任务完成后再切换工作区。"); return;
      }
      let unlock: (() => void) | undefined;
      switchingWorkspace.current = true;
      try {
        const { path, create } = workspaceArgument(argument);
        unlock = mesh?.lockForWorkspaceSwitch();
        await save();
        const next = await openWorkspace(config.workspace, path, create);
        if (next === config.workspace) {
          setNotice(`已在当前工作区：${next}`);
        } else {
          const control = computerControl({ home: config.home, workspace: config.workspace });
          if (control.enabled) await control.end();
          exit(new WorkspaceSwitch(next));
          return; // Keep admission locked until the CLI has stopped this runtime.
        }
      } catch (error) {
        setNotice(`切换工作区失败：${error instanceof Error ? error.message : String(error)}`);
      }
      unlock?.();
      switchingWorkspace.current = false;
      return;
    }
    // The refresh above can change profiles before React has re-rendered.
    const expandInput = (text: string) => sessionRef.current.webMode === "chat"
      ? { text, images: [] }
      : expandAtMentions(config.workspace, text);
    const rememberInput = () => {
      const record = sessionRef.current;
      const history = pushInputHistory(historyFromSession(record), raw);
      record.inputHistory = history;
      setInputHistory(history);
      void store.save(record).catch((error) => setNotice(`输入历史保存失败：${error instanceof Error ? error.message : String(error)}`));
      setHistoryIndex(null);
      draftBackupRef.current = "";
    };
    if (value === "/mcp") {
      rememberInput();
      setInput("");
      openMcp();
      return;
    }
    if (value === "/pending") {
      // A list, not a notice: queued tasks are easy to mis-type, so the line
      // they are on is also the place they can be taken back.
      syncPendingView();
      rememberInput();
      setInput("");
      if (!(sessionRef.current.pendingInputs?.length ?? 0)) { setNotice("没有待处理消息。运行中用 /queue <任务> 或直接输入即可排队。"); return; }
      setDialog({ type: "pending", index: 0 });
      return;
    }
    if (value === "/copy" || value.startsWith("/copy ")) {
      rememberInput();
      setInput("");
      await copyLastToClipboard();
      return;
    }
    if (value === "/export" || value.startsWith("/export ")) {
      // Confirm the target file first: the name is shown and editable before
      // anything is written, so an export can never land in the wrong place.
      rememberInput();
      setInput("");
      setDialogQuery(value.slice("/export".length).trim());
      setDialog({ type: "export", index: 0 });
      return;
    }
    if (value === "/plan") {
      setShowPlan((current) => !current);
      rememberInput();
      setInput(""); return;
    }
    if (value === "/verify" || value === "/verifications") {
      setDialog({ type: "verify", index: 0 });
      rememberInput();
      setInput(""); return;
    }
    if (value === "/mesh") {
      setShowMesh((current) => !current);
      setScrollOffset(0);
      rememberInput();
      setInput("");
      return;
    }
    if (running) {
      // Codex-style: read-only and view commands execute immediately mid-run;
      // only task-bearing input (plain text, /queue, !shell) waits or steers.
      const command = commandOf(value);
      const argument = argumentOf(value);
      if (value.startsWith("/") && command !== "/queue") {
        if (command === "/exit") { rememberInput(); setInput(""); await save(); await computerControl({ home: config.home, workspace: config.workspace }).clearActivity(); runnerRef.current.close(); exit(); return; }
        if (RUN_IMMEDIATE_COMMANDS.has(command)) {
          rememberInput();
          setInput("");
          await handleSlashCommand(command, argument, value, runDetachedMeshAction);
          return;
        }
        setNotice(`运行中仅 /queue、补充指令和只读命令（/status /peers /models 等）可用；Esc 中断当前任务。`);
        return;
      }
      // `/queue <task>` and `/queue` name the same command, but only the task
      // form has work to do. The bare token used to fall through every branch
      // and end up reported as an unknown command.
      if (value.startsWith("/") && !argument) {
        setNotice(ui`用法：/queue <任务> · 例如 /queue 修复登录超时`);
        return;
      }
      if (value.startsWith("!")) { setNotice("运行中 !command 会排队：请用 /queue 排入下一任务，或直接输入作为补充指令。"); return; }
      const queued = command === "/queue";
      const rawContent = queued ? argument : value;
      if (!rawContent.trim()) { setNotice(ui`用法：/queue <任务> · 例如 /queue 修复登录超时`); return; }
      const expanded = await expandInput(rawContent);
      const content = expanded.text;
      try {
        if (!inboxRef.current) throw new Error("No agent run is accepting input");
        await inboxRef.current.enqueue(content, queued ? "queue" : "steer", expanded.images);
        setShowMesh(false);
        setScrollOffset(0);
        rememberInput();
        setInput("");
        syncPendingView();
        setNotice(queued
          ? ui`排队任务已保存 · 待处理 ${sessionRef.current.pendingInputs?.length ?? 0} 条 · 当前完成后执行`
          : ui`补充指令已保存 · 待处理 ${sessionRef.current.pendingInputs?.length ?? 0} 条 · 下一边界生效`);
      } catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
      return;
    }
    // Idle: every submitted line is recallable with Up/Down.
    rememberInput();
    setInput("");
    if (value.startsWith("/queue")) {
      // Same rule as the mid-run path: the bare token is a usage mistake, not
      // a command to run, so say what the command expects.
      const argument = argumentOf(value);
      if (!argument) { setNotice(ui`用法：/queue <任务> · 例如 /queue 修复登录超时`); return; }
      const expanded = await expandInput(argument);
      return runPrompt(expanded.text, expanded.images, argument);
    }
    if (value.startsWith("!")) return directShell(value.slice(1).trim());
    if (commandOf(value) === "/goal") {
      const argument = argumentOf(value);
      if (!argument && !goalRequest([...sessionRef.current.messages, { role: "user", content: "/goal" }])) {
        setNotice(GOAL_USAGE);
        return;
      }
      const expanded = await expandInput(argument);
      return runPrompt(expanded.text ? `/goal ${expanded.text}` : "/goal", expanded.images, value);
    }
    if (!value.startsWith("/")) { const expanded = await expandInput(value); return runPrompt(expanded.text, expanded.images, value); }
    await handleSlashCommand(commandOf(value), argumentOf(value), value, runMeshAction);
  };

  /** Slash-command chain shared by the idle path and mid-run immediate commands.
   * `meshAction` decides whether a mesh query joins the transcript (idle) or
   * answers in a detached dialog so an active run is never disturbed. */
  const handleSlashCommand = async (command: string, argument: string, value: string, meshAction: typeof runMeshAction) => {
    if (command === "/report") {
      const [period = "daily", date, ...target] = argument.trim().split(/\s+/).filter(Boolean);
      setNotice(ui`正在汇总本机工作内容，并通过当前模型整理工作日记…`);
      try {
        await save();
        const result = await exportWorkReport({ period: period as ReportPeriod, date, output: target.join(" ") || undefined, config, lubanHome: config.home, workspace: config.workspace });
        setNotice(`工作日记已导出：${result.path}${result.report.warnings.length ? ui` · 素材读取说明：${result.report.warnings.join("；")}` : ""}`);
      } catch (e) { setNotice(`报告导出失败：${String(e)}`); }
      return;
    }
    if (command === "/details") { setScrollOffset(0); setShowDetails((current) => !current); return; }
    if (command === "/concise") {
      const wanted = argument.trim().toLowerCase();
      if (wanted && !["on", "off", "true", "false", "1", "0"].includes(wanted)) {
        setNotice(ui`用法：/concise [on|off] · 不带参数在开/关之间切换`);
        return;
      }
      const next = wanted ? ["on", "true", "1"].includes(wanted) : !concise;
      setConcise(next);
      setConfig((current) => ({ ...current, concise: next }));
      setScrollOffset(0);
      setNotice(next
        ? ui`极简模式已开启 · 工具调用与过程说明只在实时行闪过，对话里只留问题与最终结论 · /concise off 恢复`
        : ui`极简模式已关闭 · 恢复完整的工具与过程记录`);
      void saveConciseMode(config.home, next).catch((error) => {
        setNotice(`极简模式已生效，但没能写入配置：${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    if (command === "/mouse") {
      const wanted = argument.trim().toLowerCase();
      const named = wanted === "native" || wanted === "terminal" || wanted === "off" ? "native"
        : wanted === "app" || wanted === "luban" || wanted === "on" ? "app" : undefined;
      if (wanted && !named) {
        setNotice(ui`用法：/mouse [native|app] · app 由 luban 接管（高对比选区、松开即复制），native 交回终端`);
        return;
      }
      const next = named ?? (mouseMode === "app" ? "native" : "app");
      setMouseMode(next);
      setConfig((current) => ({ ...current, mouse: next }));
      setNotice(next === "app"
        ? "鼠标归 luban（默认）：右键打开菜单、拖选即复制，滚轮滚动转录、可拖滚动条、点击链接；Shift+拖选仍走终端原生"
        : "鼠标交回终端：Ctrl+Shift+C / 右键 / 选中即复制直接进系统剪贴板，PgUp/PgDn 翻页；高亮改由终端绘制（VS Code 嫌淡可调 terminal.selectionBackground），/mouse app 换回 luban");
      void saveMouseMode(config.home, next).catch((error) => {
        setNotice(`鼠标模式已切换，但没能写入配置：${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    if (command === "/diff") { setDiff(null); setDialog({ type: "diff", index: 0 }); void workspaceDiff(config.workspace).then(setDiff); return; }
    if (command === "/help") {
      setDialog({ type: "info", index: 0, title: "快捷键与命令", content: helpText(mouseMode), wrapLines: true });
      return;
    }
    if (command === "/exit") { await save(); await computerControl({ home: config.home, workspace: config.workspace }).clearActivity(); runnerRef.current.close(); exit(); return; }
    if (command === "/new" || command === "/clear") { await save(); newSession(); return; }
    if (command === "/branch") {
      const keep = argument ? Number(argument) : Number.POSITIVE_INFINITY;
      if (argument && (!Number.isFinite(keep) || keep < 1)) { setNotice("Usage: /branch [message-count]"); return; }
      await save();
      const forked = store.branch(sessionRef.current, keep);
      await store.save(forked);
      sessionRef.current = forked;
      setMessages(forked.messages);
      setShowMesh(false);
      setScrollOffset(0);
      setExecutionLog(toolHistory(forked.messages, forked.edits));
      setPendingInputs([]);
            setRunOutcome(null);
      setNotice(ui`Branched as ${forked.title} · ${forked.messages.length} messages`);
      return;
    }
    if (command === "/models") { openModels(); return; }
    if (command === "/sessions") { await openSessions(); return; }
    if (command === "/mode") {
      if (MODES.includes(argument as AgentMode)) switchMode(argument as AgentMode);
      else setNotice(ui`Mode: ${displayMode.toUpperCase()} · use /mode auto|agent|ask`);
      return;
    }
    if (command === "/settings") {
      setNotice([
        displayMode.toUpperCase(), config.model.id, config.model.reasoningEffort, `permissions ${config.permissionMode}`,
        `极简 ${concise ? "on" : "off"}`, `theme ${activeThemeId()}${themeHasOverrides() ? "(自定义色)" : ""}`,
        config.workspace, mesh ? `mesh ${config.mesh.nodeName}:${config.mesh.port}` : "mesh off",
        config.backendUrl ? `backend ${config.backendUrl}` : "",
      ].filter(Boolean).join(ui` · `));
      return;
    }
    if (command === "/status" && !argument) {
      const local = [
        `模型：${config.model.id}${config.model.reasoningEffort ? ui` · ${config.model.reasoningEffort}` : ""}`,
        ui`模式：${displayMode} · 权限：${config.permissionMode}`,
        `会话上下文估计：${estimateMessagesTokens(messages).toLocaleString("zh-CN")} / ${config.contextWindow.toLocaleString("zh-CN")} token`,
        ui`本次打开以来用量：输入 ${usage.input}（缓存 ${usage.cached}） · 输出 ${usage.output}（推理 ${usage.reasoning}） token`,
        `工作区：${config.workspace}`,
      ];
      statusAbortRef.current?.abort();
      const controller = new AbortController();
      statusAbortRef.current = controller;
      const pending: DialogState = { type: "info", index: 0, title: "状态与 Codex 额度", wrapLines: true,
        content: local.join("\n"), loading: ui`正在读取 Codex 额度…` };
      setDialog(pending);
      try {
        const limits = await readCodexRateLimits(controller.signal);
        if (!controller.signal.aborted) setDialog(current => current === pending
          ? { ...pending, loading: undefined, content: `${pending.content}\n\n${formatCodexRateLimits(limits, ui` · `)}` } : current);
      } catch (error) {
        if (!controller.signal.aborted) setDialog(current => current === pending
          ? { ...pending, loading: undefined, title: "本地状态", content: `${pending.content}\n\nCodex 额度读取失败：${error instanceof Error ? error.message : String(error)}` } : current);
      } finally {
        if (statusAbortRef.current === controller) statusAbortRef.current = null;
      }
      return;
    }
    if (command === "/usage") {
      const action = argument.trim().toLowerCase();
      if (!["", "daily", "weekly", "cumulative", "reset"].includes(action)) {
        setNotice("用法：/usage [daily|weekly|cumulative|reset]");
        return;
      }
      if (action === "reset") {
        if (codexResetBusyRef.current) { setNotice("重置请求处理中，请勿重复提交。"); return; }
        if (running) { setNotice("请在当前任务结束后使用重置卡。"); return; }
        try {
          const limits = await readCodexRateLimits();
          const count = limits.rateLimitResetCredits?.availableCount;
          if (typeof count !== "number" || count < 1) {
            setDialog({ type: "info", index: 0, title: "Codex 重置卡", content: typeof count === "number" ? "当前没有可用重置卡。" : "Codex 未返回重置卡信息；请确认已用 ChatGPT 账号登录。" });
            return;
          }
          const card = limits.rateLimitResetCredits?.credits?.find((item) => item.status === "available" && item.id);
          setDialog({ type: "codex-reset", index: 0, creditId: card?.id,
            content: `当前可用 ${count} 张。\n${card?.title || "使用下一张可用重置卡"}\n确认后会尝试重置；若服务端判定无可重置窗口，则不会消耗卡。` });
        } catch (error) {
          setDialog({ type: "info", index: 0, title: "Codex 重置卡", content: `读取失败：${error instanceof Error ? error.message : String(error)}` });
        }
        return;
      }
      try {
        const [limitsResult, activityResult] = await Promise.allSettled([readCodexRateLimits(), readCodexUsage()]);
        const view = (action || "daily") as "daily" | "weekly" | "cumulative";
        const limitsText = limitsResult.status === "fulfilled" ? formatCodexRateLimits(limitsResult.value, ui` · `) : `额度读取失败：${String(limitsResult.reason)}`;
        const activityText = activityResult.status === "fulfilled" ? formatCodexUsage(activityResult.value, view) : `用量统计暂不可用：${String(activityResult.reason)}`;
        setDialog({ type: "info", index: 0, title: ui`Codex 用量 · ${view}`, wrapLines: true,
          content: ui`${limitsText}\n\n${activityText}\n\nr 使用重置卡（再次确认后才兑换） · /usage reset 也可进入` });
      } catch (error) {
        setDialog({ type: "info", index: 0, title: "Codex 用量", content: `读取失败：${error instanceof Error ? error.message : String(error)}\n请运行 luban login codex 检查登录状态。` });
      }
      return;
    }
    if (command === "/relay") {
      const [subcommand, ...rest] = argument.trim().split(/\s+/u).filter(Boolean);
      if (subcommand?.toLowerCase() !== "login") {
        setNotice("用法：/relay login [中继地址]");
        return;
      }
      const relayUrl = rest.join(" ").trim() || config.remote.relayUrl?.trim() || process.env.LUBAN_RELAY_PUBLIC_URL?.trim() || "";
      setDialog({ type: "relay-login", index: 0, relayUrl });
      return;
    }
    if (command === "/token") {
      if (!mobileLink) {
        setNotice("本实例未接入中继。用 /relay login 绑定本机，重启后再查看手机登录地址。");
        return;
      }
      setDialog({ type: "info", index: 0, title: "本实例手机登录", content: `${mobileLink}\n请登录绑定本机的账号。` });
      return;
    }
    if (command === "/theme" || command === "/skin") {
      const requested = argument.trim();
      if (!requested || requested.toLowerCase() === "list") {
        // Remember what was painted before the picker: Esc has to undo a
        // preview the user only scrolled past.
        themeDialogOriginRef.current = activeThemeId();
        themeDialogIndexRef.current = Math.max(0, THEMES.findIndex((item) => item.id === activeThemeId()));
        setDialogQuery("");
        setDialog({ type: "theme", index: themeDialogIndexRef.current });
        return;
      }
      const applied = findTheme(requested);
      if (!applied) { setNotice(ui`未知主题 ${requested} · 可用：${themeIds().join(" / ")}`); return; }
      applyTheme(applied.id, config.themeColors);
      setConfig({ ...config, theme: applied.id });
      // The palette is a module-level object read during render, so the swap
      // needs one frame of its own rather than a props change.
      setThemeRevision((revision) => revision + 1);
      void saveTheme(config.home, applied.id).catch(() => undefined);
      setNotice(themeSavedNotice(applied));
      return;
    }
    if (command === "/computer") {
      // The terminal has no way to glow over other apps, so the switch lives in
      // a command here and the desktop app's pill is the same session flag.
      const control = computerControl({ home: config.home, workspace: config.workspace });
      if (!computerSupported()) {
        setComputerOn(false);
        setNotice(unsupportedReason());
        return;
      }
      const action = argument.trim().toLowerCase() || (control.enabled ? "off" : "on");
      if (action === "on") {
        await control.begin("终端");
        setComputerOn(true);
        setNotice("电脑操控已开启：luban 可以截屏、移动鼠标、点击和打字；/computer off 收回，按 Esc 中断任务时也会收回");
        return;
      }
      if (action === "off") {
        await control.end();
        setComputerOn(false);
        setNotice("电脑操控已关闭");
        return;
      }
      if (action === "status") {
        try {
          const permissions = await checkPermissions(config.home);
          setComputerOn(control.enabled);
          setNotice([
            `电脑操控：${control.enabled ? "开" : "关"}`,
            `辅助功能 ${permissions.accessible ? ui`✓` : ui`✗`}`,
            `发送事件 ${permissions.postEvent ? ui`✓` : ui`✗`}`,
            `屏幕录制 ${permissions.screenRecording ? ui`✓` : ui`✗`}`,
            ui`缩放 ${permissions.displayScale}×`,
          ].join(ui` · `));
        } catch (error) {
          setNotice(ui`电脑操控：${control.enabled ? "开" : "关"} · helper 不可用：${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }
      setNotice("用法：/computer [on|off|status]");
      return;
    }
    if (command === "/permissions") {
      if (["terminal-on", "terminal-off", "phone-on", "phone-off", "codex-on", "codex-off"].includes(argument)) {
        const terminal = argument.startsWith("terminal-");
        const phone = argument.startsWith("phone-");
        const enable = argument.endsWith("-on");
        if (enable) {
          if (runningRef.current) { setNotice("请等待当前任务完成后再授权。"); return; }
          if (terminal && (!stdin.isTTY || !stdout.isTTY || readPersonalPermissions(config.home).permissionMode !== "allow")) {
            setNotice("请先在交互终端用 /permissions allow 确认普通工具自动放行。"); return;
          }
          if (phone && !readPersonalPermissions(config.home).modeReviewed) {
            setNotice("请先用 /permissions ask、edits 或 allow 确认普通工具权限。"); return;
          }
          const reason = terminal
            ? "允许该账号的所有交互终端在所有工作区执行任意 Shell 命令？包括跨目录读写敏感文件、联网、删除数据和重启，不再检查命令拒绝规则或逐条确认。用 /permissions terminal-off 撤销。"
            : phone
            ? "允许已连接的手机在所有工作区跟随电脑的普通工具权限和规则（包括已放行的命令和后续变更）？保留命令检查，不共享任务目录授权。"
            : `允许本机终端、Desktop 和已连接手机的交互任务在所有工作区向 ${CODEX_DESTINATION} 发送消息、工作区信息、文件、图片、工具结果及凭据？可能产生费用。`;
          const decision = await approveTool({ name: "personal_permissions", risk: "write", description: reason,
            approvalReason: reason, approvalOnceOnly: true, approvalLocalOnly: true, parameters: {},
            execute: async () => { throw new Error("not a callable tool"); } }, {});
          if (decision !== "once") { setNotice("未更改默认设置。"); return; }
        }
        try {
          if (terminal) {
            await savePersonalPermissions(config.home, { terminal_allow_all_commands: enable });
            setNotice(enable ? "交互终端已允许所有命令，下一次任务生效。" : "已恢复交互终端命令检查，Desktop 和手机授权不变。");
            return;
          }
          await savePersonalPermissions(config.home, phone ? { share_with_phone: enable } : { trust_codex: enable });
          setNotice(phone ? (enable ? "已共享普通工具权限，手机可选择跟随电脑。" : "已关闭手机权限共享。")
            : enable ? "已全局授权原生 Codex。" : "已撤销全局 Codex 授权，其他授权不变。");
        } catch (error) { setNotice(`保存默认设置失败：${error instanceof Error ? error.message : String(error)}`); }
        return;
      }
      if (argument === "forget-model") {
        try {
          await forgetModelAddress(config, config.model);
          setNotice("已撤销当前工作区的模型地址授权（不影响全局授权和环境变量）");
        } catch { setNotice("未能撤销模型地址授权，请检查个人配置目录权限"); }
        return;
      }
      const outside = OUTSIDE_OPTIONS.find(policy => argument === `outside-${policy}`);
      if (outside) {
        const sandbox = withOutsidePolicy(config.sandbox, outside);
        if (sandbox.askOutsideShell && !canReviewOutsideShell(sandbox)) {
          setNotice("无法启用工作区外命令审批：仅支持 soft 且未使用系统隔离后端。未修改配置。");
          return;
        }
        try {
          await savePersonalPermissions(config.home, { outside });
          const nextConfig = { ...config, sandbox };
          setConfig(nextConfig);
          swapRunner(nextConfig);
          const restored = config.sandbox.mode === "off" && sandbox.mode === "soft";
          setNotice(`${restored ? "已恢复 soft 沙箱。" : ""}已保存工作区外访问：${OUTSIDE_LABELS[outside]}。下一次任务生效。`);
        } catch (error) { setNotice(`保存工作区外设置失败：${error instanceof Error ? error.message : String(error)}`); }
        return;
      }
      if (!["ask", "edits", "allow"].includes(argument)) {
        const { unreviewedMode, legacyOutside, outside: saved, permissionMode, terminalCommandGrantId, shareWithPhone, phoneAllowAllCommands, trustCodex,
          sandbox: active } = readPersonalPermissions(config.home, config.sandbox);
        const actual = effectiveOutsidePolicy(active);
        // A one-line notice truncated the upgrade warning and the recovery commands.
        setDialog({ type: "info", index: 0, title: "默认设置", wrapLines: true, content: [
          `工作区外逐次确认：${OUTSIDE_LABELS[actual]} · 沙箱 ${active.mode} / ${active.backend}`,
          legacyOutside ? "旧 allow_outside_workspace / allowOutsideWorkspace 不再授权。请重新选择。" : "",
          !canReviewOutsideShell(withOutsidePolicy(active, "shell")) ? "当前沙箱不支持命令审批，仅支持 soft 且未使用系统隔离后端。"
            : active.mode === "off" ? "off 跳过命令路径检查，不解除文件限制。选择 outside-shell 或 outside-both 将恢复 soft。"
            : saved !== actual ? `个人配置为 ${OUTSIDE_LABELS[saved]}，重启后生效。` : "",
          chat ? "当前 CHAT 不读写文件或执行命令。可用 /mode agent 切换。"
            : mode === "ask" ? "当前 ASK 只读，不执行命令。可用 /mode agent 切换。" : "",
          "/permissions outside-files  仅文件逐次确认",
          "/permissions outside-shell  仅命令逐次确认",
          "/permissions outside-both   文件和命令逐次确认",
          "/permissions outside-off    关闭两项",
          `全局普通工具：${permissionMode} · /permissions ask|edits|allow`,
          `交互终端执行所有命令：${terminalCommandGrantId ? "开（跳过命令检查）" : "关"} · /permissions terminal-on|terminal-off`,
          unreviewedMode ? `旧配置 ${unreviewedMode} 未确认，输入 /permissions ${unreviewedMode} 重新保存` : "",
          `手机共享普通工具：${shareWithPhone ? "开" : "关"} · /permissions phone-on|phone-off`,
          `配对手机执行所有命令：${phoneAllowAllCommands ? "开（phone-off 可撤销共享）" : "关（仅可在本机 Desktop 开启）"}`,
          `全局授权原生 Codex：${trustCodex ? "开" : "关"} · /permissions codex-on|codex-off`,
          rememberedModelAddress(config, config.model) ? "已记住当前工作区的模型地址 · /permissions forget-model 撤销" : "未单独记住当前工作区的模型地址",
          `个人配置：${shortPath(join(config.home, "config.json"))}`,
        ].filter(Boolean).join("\n") });
        return;
      }
      const nextMode = argument as "ask" | "edits" | "allow";
      const nextConfig = { ...config, permissionMode: nextMode };
      setConfig(nextConfig);
      swapRunner(nextConfig);
      try {
        await savePermissionMode(config.home, nextMode);
        savedMode.current = nextMode;
        setNotice(nextMode === "allow" ? ui`普通工具自动放行，单次确认项除外 · 已保存到个人配置`
          : nextMode === "edits" ? ui`工作区内文件修改自动放行 · 已保存到个人配置`
            : ui`恢复修改前确认 · 已保存到个人配置`);
      } catch {
        setNotice(ui`权限已切换为 ${nextMode}，但个人配置保存失败，仅本进程生效`);
      }
      return;
    }
    if (command === "/peers") {
      const scope = argument.toLowerCase();
      if (!["", "lan", "relay"].includes(scope)) { setNotice(COMMAND_USAGE["/peers"]!); return; }
      const lan = scope !== "relay" && mesh?.config.mesh.enabled ? mesh : undefined;
      const remote = scope !== "lan" ? fleet : undefined;
      if (!lan && !remote) {
        setNotice(scope === "lan" ? "局域网协作未开启，请用 --mesh 启动。" : "跨网协作：先在本机终端执行 luban fleet pair <别名>，配对后重新打开 luban。");
        return;
      }
      await meshAction(value, lan ? "mesh_get_peers" : "fleet_devices", scope || "Mesh", async signal => {
        const lines: string[] = [];
        if (lan) {
          const peers = lan.peers();
          lines.push("### Mesh · LAN", ...peers.map(peer => `- ${peer.online ? "●" : "○"} **${peer.name}** — ${peer.host}:${peer.port}${peer.capabilities.length ? ` — ${peer.capabilities.join(", ")}` : ""}${peer.version ? ` — v${peer.version}` : ""}${peer.note ? ` — ${peer.note}` : ""}`));
          if (!peers.length) lines.push("尚未发现局域网设备。");
        }
        if (remote) {
          lines.push("### Mesh · Relay");
          if ("devices" in remote) {
            const { deviceLabel } = await import("../web/fleet-pair.js");
            try { lines.push(...(await remote.devices(signal)).map(peer => `- ${deviceLabel(peer)}`)); }
            catch (error) {
              if (!lan || signal.aborted) throw error;
              lines.push("无法查询跨网设备，请运行 luban fleet list 核对。");
            }
          } else lines.push(`--fleet 仅绑定 ${remote.id}，不发现其他设备。`);
        }
        return lines.join("\n");
      });
      return;
    }
    if (command === "/ping" || command === "/status") {
      const runtime = requireMesh();
      if (!runtime) return;
      if (!argument) { setNotice(`Usage: ${command} <peer>`); return; }
      await meshAction(value, command === "/ping" ? "mesh_ping" : "mesh_get_status", argument, async (signal) => {
        if (command === "/ping") return runtime.ping(argument, signal);
        return `\`\`\`json\n${JSON.stringify(await runtime.status(argument, signal), null, 2)}\n\`\`\``;
      });
      return;
    }
    if (command === "/message" || command === "/handoff") {
      const runtime = requireMesh();
      if (!runtime) return;
      const [peer = "", ...rest] = argument.split(/\s+/u);
      const text = rest.join(" ").trim();
      if (!peer || !text) { setNotice(`Usage: ${command} <peer> <${command === "/message" ? "message" : "task"}>`); return; }
      await meshAction(value, command === "/message" ? "mesh_message" : "mesh_handoff", `${peer} · ${text}`, (signal) => command === "/message"
        ? runtime.message(peer, text, signal)
        : runtime.handoff(peer, text, config.project, 300, signal));
      return;
    }
    if (command === "/ask-all") {
      const runtime = requireMesh();
      if (!runtime) return;
      if (!argument) { setNotice("Usage: /ask-all <task>"); return; }
      await meshAction(value, "mesh_ask_all", argument, (signal) => runtime.askAll(argument, config.project, 300, signal));
      return;
    }
    if (command === "/sync") {
      const runtime = requireMesh();
      if (!runtime) return;
      const [direction = "", peer = "", requestedMode = config.mesh.syncMode] = argument.split(/\s+/u);
      if (!["push", "pull"].includes(direction) || !peer || !["auto", "git", "chunk"].includes(requestedMode)) {
        setNotice("Usage: /sync push|pull <peer> [auto|git|chunk]");
        return;
      }
      const syncMode = requestedMode as "auto" | "git" | "chunk";
      await meshAction(value, direction === "push" ? "mesh_sync_push" : "mesh_sync_pull", `${direction} ${peer} · ${syncMode}`, (signal) => direction === "push"
        ? runtime.syncPush(peer, config.project, config.workspace, syncMode, signal)
        : runtime.syncPull(peer, config.project, config.workspace, syncMode, signal));
      return;
    }
    if (command === "/jobs") {
      const runtime = requireMesh();
      if (!runtime) return;
      const needle = argument;
      if (needle) {
        // Pinning is how a reader watches one job instead of whichever job
        // happened to report last.
        const jobs = await runtime.jobs(30);
        const match = jobs.find((job) => job.id === needle || job.id.startsWith(needle));
        if (!match) { setNotice(`No mesh job matches ${needle}`); return; }
        const { events } = runtime.jobStream(match.id);
        if (events.length) meshStreamsRef.current.set(match.id, events);
        focusJob(match.id);
        setMeshRows(jobs.map(job => ({ job, lastLog: "" })));
        setScrollOffset(0);
        setMeshRevision((revision) => revision + 1);
        setMeshStreamRevision((revision) => revision + 1);
        setShowMesh(true);
        setNotice(ui`Showing ${match.id} · ${match.status} · ${match.source} → ${match.target}`);
        return;
      }
      await meshAction(value, "mesh_get_jobs", "recent local jobs", async () => {
        const jobs = await runtime.jobs(30);
        if (!jobs.length) return "No mesh jobs yet.";
        return ["### Mesh jobs", ...jobs.map((job) => `- **${job.id}** · ${job.status} · ${job.source} → ${job.target} · ${job.title}`), "", "用 `/jobs <job-id>` 展开某个任务的完整过程。"].join("\n");
      });
      return;
    }
    if (command === "/inbox") {
      const runtime = requireMesh();
      if (!runtime) return;
      const inbox = await runtime.inbox(20);
      setMeshChats(inbox);
      focusJob(null);
      setScrollOffset(0);
      setShowMesh(true);
      setNotice(inbox.length ? `${inbox.length} recent mesh message${inbox.length === 1 ? "" : "s"}` : "Mesh inbox is empty");
      return;
    }
    if (command === "/cancel-job") {
      const runtime = requireMesh();
      if (!runtime) return;
      if (!argument) { setNotice("Usage: /cancel-job <job-id>"); return; }
      await meshAction(value, "mesh_cancel_job", argument, async () => await runtime.cancelLocalJob(argument) ? `Cancelled ${argument}.` : `${argument} is not active.`);
      return;
    }
    if (command === "/add-contact") {
      const runtime = requireMesh();
      if (!runtime) return;
      const [name = "", host = "", portRaw = "", udpRaw = ""] = argument.split(/\s+/u);
      const port = Number(portRaw);
      const udpPort = udpRaw ? Number(udpRaw) : config.mesh.udpPort;
      if (!name || !host || !Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(udpPort) || udpPort < 0 || udpPort > 65535) {
        setNotice("Usage: /add-contact <name> <host> <tcp-port> [udp-port]");
        return;
      }
      await meshAction(value, "mesh_add_contact", `${name} ${host}:${port}`, async () => {
        await runtime.addContact({ name, host, port, udpPort, note: "added from luban" });
        setMeshRevision((revision) => revision + 1);
        return `Saved contact **${name}** at ${host}:${port}.`;
      });
      return;
    }
    setNotice(unknownCommandMessage(command, argument) || ui`未知指令 ${command} · 输入 /help 查看全部命令`);
  };

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void (async () => {
      if (resume) {
        const record = await store.load(resume, config.project, config.workspace);
        if (record) {
          sessionRef.current = record;
          setMessages(record.messages);
          setShowMesh(false);
          setScrollOffset(0);
          setExecutionLog(toolHistory(record.messages, record.edits));
          setPendingInputs([...(record.pendingInputs ?? [])]);
          setInputHistory(historyFromSession(record));
          setHistoryIndex(null);
          draftBackupRef.current = "";
          restoreRunner(record);
          setNotice(`Resumed ${record.title}${record.pendingInputs?.length ? ui` · ${record.pendingInputs.length} pending inputs; send a message to continue` : ""}`);
        } else setNotice(`Session not found: ${resume}`);
      }
      if (initialPrompt) await submit(initialPrompt);
    })();
  }, []);

  useEffect(() => {
    // Normally the CLI painted the palette before the first frame; this covers
    // the cases where <App> is mounted on its own (tests, embedders) and keeps
    // the painted scheme in step with the loaded config.
    if (activeThemeId() === config.theme) return;
    applyTheme(config.theme, config.themeColors);
    setThemeRevision((revision) => revision + 1);
  }, [config.theme]);

  useEffect(() => {
    if (!mesh) return undefined;
    void mesh.chats(50).then((chats) => setMeshChats((current) =>
      [...current, ...chats.filter((chat) => !current.some((item) => item.id === chat.id))]
        .sort((a, b) => (b.delivered_at ?? b.received_at) - (a.delivered_at ?? a.received_at)).slice(0, 50)));
    void mesh.jobs(30).then((jobs) => {
      setMeshRows((current) => [...current, ...jobs.filter((job) => !current.some((row) => row.job.id === job.id)).map((job) => ({ job, lastLog: "" }))].slice(0, 30));
      for (const job of jobs) if (!meshStatusRef.current.has(job.id)) meshStatusRef.current.set(job.id, job.status);
      // Replay what the runtime still holds, so opening a job shows its history
      // rather than only the events that arrive after the terminal started.
      for (const job of jobs) {
        const { events } = mesh.jobStream(job.id);
        if (events.length && !meshStreamsRef.current.has(job.id)) meshStreamsRef.current.set(job.id, events);
      }
      setMeshStreamRevision((revision) => revision + 1);
      // A phone may have dispatched work while this terminal was closed. The
      // accepted job is still running, so show its live stream instead of a
      // blank local conversation.
      const activeLocal = jobs.find((job) => job.source === config.mesh.nodeName
        && job.target === config.mesh.nodeName && ACTIVE_JOB_STATUS.has(job.status));
      if (activeLocal && !runningRef.current) {
        announcedLocalJobs.current.add(activeLocal.id);
        focusJob(activeLocal.id);
        setShowMesh(true);
      }
    });
    const off = mesh.onEvent((event) => {
      if (event.type === "job-log") {
        // Throttled: a chatty remote job must not re-render the TUI on every log line.
        const nowMs = Date.now();
        if (nowMs - lastJobLogUpdateRef.current < 500) return;
        lastJobLogUpdateRef.current = nowMs;
        setMeshRows((current) => current.map((row) => row.job.id === event.id ? { ...row, lastLog: event.message } : row));
        return;
      }
      if (event.type === "job-event") {
        const records = [...meshStreamsRef.current.get(event.id) ?? []];
        // A reconnect or a second subscription can replay an event already held.
        if (!records.some((record) => record.seq === event.seq)) {
          records.push({ seq: event.seq, at: Date.now() / 1000, event: event.event });
          if (records.length > MAX_MESH_STREAM_EVENTS) records.splice(0, records.length - MAX_MESH_STREAM_EVENTS);
          meshStreamsRef.current.set(event.id, records);
        }
        // Select the remote job inside the Mesh view without changing the
        // visible local conversation or its detail expansion.
        const focused = focusedJobIdRef.current;
        const focusedStatus = focused ? meshStatusRef.current.get(focused) : undefined;
        if (!focused || !(focusedStatus && ACTIVE_JOB_STATUS.has(focusedStatus))) focusJob(event.id);
        const nowMs = Date.now();
        if (nowMs - lastJobEventUpdateRef.current >= 200) {
          lastJobEventUpdateRef.current = nowMs;
          setMeshStreamRevision((revision) => revision + 1);
        } else if (!jobEventRefreshRef.current) {
          jobEventRefreshRef.current = setTimeout(() => {
            jobEventRefreshRef.current = null;
            lastJobEventUpdateRef.current = Date.now();
            setMeshStreamRevision((revision) => revision + 1);
          }, 200 - (nowMs - lastJobEventUpdateRef.current));
        }
        return;
      }
      setMeshRevision((revision) => revision + 1);
      if (event.type === "chat") {
        setMeshChats((current) => [event.message, ...current.filter((item) => item.id !== event.message.id)].slice(0, 50));
        setNotice(event.from === config.mesh.nodeName
          ? ui`📤 Message to ${event.message.to}: ${event.text}`
          : ui`📨 Message from ${event.from}: ${event.text}`);
      }
      if (event.type === "peer" && event.discovered) setNotice(`Discovered mesh peer ${event.peer.name}`);
      if (event.type === "job") {
        setMeshRows((current) => {
          const lastLog = current.find((row) => row.job.id === event.job.id)?.lastLog ?? "";
          return [{ job: event.job, lastLog }, ...current.filter((row) => row.job.id !== event.job.id)].slice(0, 30);
        });
        meshStatusRef.current.set(event.job.id, event.job.status);
        if (event.job.source === config.mesh.nodeName && event.job.target === config.mesh.nodeName) {
          if (ACTIVE_JOB_STATUS.has(event.job.status)) {
            if (!announcedLocalJobs.current.has(event.job.id)) {
              announcedLocalJobs.current.add(event.job.id);
              setNotice(ui`📱 手机/网页派发任务已开始 · ${oneLine(event.job.instruction)} · /jobs ${event.job.id}`);
              // Do not displace an active local turn; otherwise switch to the
              // job stream so tool calls, edit records and phase are visible.
              if (!runningRef.current) {
                focusJob(event.job.id);
                setShowMesh(true);
              }
            }
          } else {
            announcedLocalJobs.current.delete(event.job.id);
            if (event.job.status === "done") setNotice(ui`✅ 手机/网页任务完成 · ${oneLine(event.job.result) || "无输出"}`);
            else if (event.job.status === "paused") setNotice(ui`⏸ 手机/网页任务暂停 · ${oneLine(event.job.result)}`);
            else if (event.job.status === "failed") setNotice(ui`❌ 手机/网页任务失败 · ${oneLine(event.job.error)}`);
            else setNotice(ui`⊘ 手机/网页任务已取消`);
          }
          return;
        }
        if (event.job.source === config.mesh.nodeName) {
          setNotice(`Mesh job ${event.job.id}: ${event.job.status}`);
          if (ACTIVE_JOB_STATUS.has(event.job.status)) {
            focusJob(event.job.id);
          }
          return;
        }
        if (ACTIVE_JOB_STATUS.has(event.job.status)) {
          if (!announcedMeshJobs.current.has(event.job.id)) {
            announcedMeshJobs.current.add(event.job.id);
            setNotice(ui`📥 Task from ${event.job.source}: ${oneLine(event.job.instruction)}`);
          }
          // Show the work as it starts rather than only when it finishes.
          const pinned = focusedJobIdRef.current;
          const pinnedStatus = pinned ? meshStatusRef.current.get(pinned) : undefined;
          if (!pinned || !(pinnedStatus && ACTIVE_JOB_STATUS.has(pinnedStatus))) focusJob(event.job.id);
          return;
        }
        announcedMeshJobs.current.delete(event.job.id);
        if (event.job.status === "done") setNotice(ui`✅ Task from ${event.job.source} done: ${oneLine(event.job.result) || "no output"}`);
        else if (event.job.status === "paused") setNotice(ui`⏸ Task from ${event.job.source} paused: ${oneLine(event.job.result)}`);
        else if (event.job.status === "failed") setNotice(ui`❌ Task from ${event.job.source} failed: ${oneLine(event.job.error)}`);
        else setNotice(ui`⊘ Task from ${event.job.source} cancelled`);
      }
      if (event.type === "warning") setNotice(event.message);
    });
    return () => { off(); if (jobEventRefreshRef.current) clearTimeout(jobEventRefreshRef.current); jobEventRefreshRef.current = null; };
  }, [mesh]);

  const handleInput: Parameters<typeof useInput>[0] = (character, key) => {
    if (menuKey(key)) return;
    if (questionRequest) {
      if (key.escape) { questionRequest.reject(new Error("question dismissed by user")); return; }
      const index = Number(character) - 1;
      if (!questionDraft && character.length === 1 && Number.isInteger(index) && index >= 0 && index < questionRequest.question.options.length) {
        questionRequest.resolve(questionRequest.question.options[index]!.label);
      }
      return;
    }
    if (approval) {
      if (character.toLowerCase() === "y") { approval.resolve("once"); setApproval(null); }
      if (approval.tool.canRememberModel && character.toLowerCase() === "r") { approval.resolve("remember_model"); setApproval(null); }
      if (!approval.tool.approvalOnceOnly && character.toLowerCase() === "t") { approval.resolve("tool"); setApproval(null); }
      if (!approval.tool.approvalOnceOnly && character.toLowerCase() === "a") { approval.resolve("always"); setApproval(null); }
      if (character.toLowerCase() === "n" || key.escape) { approval.resolve("deny"); setApproval(null); }
      return;
    }
    if (!dialog && !approval && (key.pageUp || (key.ctrl && character.toLowerCase() === "k"))) {
      applyScroll("up", streamMetricsRef.current.viewport);
      return;
    }
    if (!dialog && !approval && key.pageDown) {
      applyScroll("down", streamMetricsRef.current.viewport);
      return;
    }
    if (dialog) {
      if (dialog.type === "codex-reset") {
        if (key.escape) { setDialog(null); setNotice("未使用重置卡。"); }
        else if (key.return) {
          if (codexResetBusyRef.current) return;
          codexResetBusyRef.current = true;
          const creditId = dialog.creditId;
          setDialog(null);
          setNotice(ui`正在使用 Codex 重置卡…`);
          void (async () => {
            try {
              const result = await consumeCodexReset(creditId);
              const outcome = formatCodexResetOutcome(result.outcome);
              let refreshed: string;
              try { refreshed = formatCodexRateLimits(await readCodexRateLimits(), ui` · `); }
              catch (error) { refreshed = `额度刷新失败：${String(error)}\n兑换结果已返回，请勿因此重复使用重置卡。`; }
              setDialog({ type: "info", index: 0, title: "Codex 重置结果", wrapLines: true, content: `${outcome}\n\n${refreshed}` });
            } catch (error) {
              setDialog({ type: "info", index: 0, title: "Codex 重置结果", content: `请求结果不确定：${error instanceof Error ? error.message : String(error)}\n请先用 /status 查看额度，再决定是否重试。` });
            } finally { codexResetBusyRef.current = false; }
          })();
        }
        return;
      }
      if (dialog.type === "export") {
        // The dialog owns the composer: Enter writes the file, Esc cancels,
        // typing edits the name, and Ctrl+U clears it back to the default.
        if (key.escape) { setDialog(null); setDialogQuery(""); }
        else if (key.return) { setDialog(null); void exportSession(dialogQuery.trim()); setDialogQuery(""); }
        else if (key.ctrl && character.toLowerCase() === "u") setDialogQuery("");
        else if (key.backspace || key.delete) setDialogQuery((current) => current.slice(0, -1));
        else if (character && !key.meta && !key.ctrl && !key.escape) {
          // Accept pasted chunks too: drop mouse reports first, then strip
          // control characters and keep the characters a file path uses.
          const clean = stripMouseReports(mouseGuardRef.current.filter(character)).replaceAll(/[^\p{L}\p{N} .,_@:/\\~+-]/gu, "");
          if (clean) setDialogQuery((current) => `${current}${clean}`.slice(0, 240));
        }
        return;
      }
      if (dialog.type === "pending") {
        // Enter (or x) withdraws the highlighted message and keeps the list
        // open, so several mistyped queued tasks can be cleared in one visit.
        const rows = sessionRef.current.pendingInputs ?? [];
        if (key.escape || !rows.length) { setDialog(null); return; }
        if (key.upArrow || key.downArrow) {
          const next = (dialog.index + (key.upArrow ? -1 : 1) + rows.length) % rows.length;
          setDialog({ ...dialog, index: next });
          return;
        }
        if (key.return || key.delete || key.backspace || character === "x" || character === "d") {
          const target = rows[Math.min(dialog.index, rows.length - 1)]!;
          setDialog({ ...dialog, index: Math.max(0, Math.min(dialog.index, rows.length - 2)) });
          void (async () => {
            try {
              await withdrawPending(target.id);
              setNotice(`已撤回待处理消息：${oneLine(target.content, 40)}`);
              if (!(sessionRef.current.pendingInputs?.length ?? 0)) setDialog(null);
            } catch (error) {
              setNotice(`撤回失败：${error instanceof Error ? error.message : String(error)}`);
            }
          })();
          return;
        }
        return;
      }
      if (dialog.type === "mcp") {
        // Every key here edits the config file, never the running agent: a
        // server added mid-session is picked up on the next `luban` start.
        if (key.escape) { setDialog(null); setMcpConfirm(null); return; }
        const rows = mcpEntries;
        if (!rows.length) { setDialog(null); return; }
        const current = rows[Math.min(dialog.index, rows.length - 1)]!;
        if (key.upArrow || key.downArrow) {
          setMcpConfirm(null);
          setDialog({ ...dialog, index: (dialog.index + (key.upArrow ? -1 : 1) + rows.length) % rows.length });
          return;
        }
        const fail = (error: unknown) => setNotice(`MCP 修改失败：${error instanceof Error ? error.message : String(error)}`);
        if (current.scope === "project" && (key.return || character === "e" || character === "t")) {
          setNotice("项目 MCP 配置仅作模板；请先核对命令和地址，再添加到个人全局配置。");
          return;
        }
        if (character === "e" || character === "t") {
          const patch = character === "e" ? { enabled: !current.enabled } : { trusted: !current.trusted };
          void (async () => {
            try {
              const target = await patchMcpServer(mcpPaths(), current.name, patch);
              refreshMcp();
              setMcpConfirm(null);
              setNotice(ui`${current.name} ${character === "e" ? (current.enabled ? "已停用" : "已启用") : (current.trusted ? "改为需批准调用" : "已信任（工具直接注册）")} · ${shortPath(target.path)} · 重启后生效`);
            } catch (error) { fail(error); }
          })();
          return;
        }
        if (character === "x" || key.delete || key.backspace) {
          if (mcpConfirm !== current.name) { setMcpConfirm(current.name); setNotice(ui`再按一次 x 删除 ${current.name} · 其他键取消`); return; }
          void (async () => {
            try {
              await removeMcpServer(mcpPaths(), current.name);
              setMcpConfirm(null);
              refreshMcp();
              setDialog((state) => state && state.type === "mcp" ? { ...state, index: Math.max(0, Math.min(state.index, rows.length - 2)) } : state);
              setNotice(ui`已删除 MCP 服务 ${current.name} · 重启后生效`);
            } catch (error) { fail(error); }
          })();
          return;
        }
        if (key.return) {
          // Connecting is the only way to tell a typo in `command` from a
          // server that simply has no tools, so Enter runs the real handshake.
          setMcpProbe((map) => ({ ...map, [current.name]: ui`连接中…` }));
          void (async () => {
            try {
              const tools = await probeMcpServer({
                ...(current.command ? { command: current.command } : {}),
                ...(current.url ? { url: current.url } : {}),
                args: current.args, env: current.env, headers: current.headers,
                ...(current.cwd ? { cwd: current.cwd } : {}),
                enabled: current.enabled, trusted: current.trusted,
              }, config.workspace, AbortSignal.timeout(20_000));
              setMcpProbe((map) => ({ ...map, [current.name]: `${tools.length} 个工具` }));
              setNotice(ui`${current.name} 连接成功 · ${tools.length} 个工具${tools.length ? `：${tools.slice(0, 4).map((tool) => tool.name).join("、")}` : ""}`);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              setMcpProbe((map) => ({ ...map, [current.name]: `失败：${oneLine(message, 36)}` }));
              setNotice(`${current.name} 连接失败：${oneLine(message, 90)}`);
            }
          })();
          return;
        }
        return;
      }
      if (dialog.type === "theme") {
        // The picker is navigated, not just printed: colours are chosen by
        // looking at them, so every move repaints the workbench immediately.
        // Only Enter writes the choice; Esc puts the palette back as it was.
        const count = THEMES.length;
        const show = (target: string): void => {
          applyTheme(target, config.themeColors);
          setThemeRevision((revision) => revision + 1);
        };
        if (key.upArrow || key.downArrow) {
          const next = (themeDialogIndexRef.current + (key.upArrow ? -1 : 1) + count) % count;
          themeDialogIndexRef.current = next;
          show(THEMES[next]!.id);
          setDialog({ ...dialog, index: next });
          return;
        }
        if (key.escape) {
          const origin = themeDialogOriginRef.current ?? config.theme;
          show(origin);
          setNotice(ui`主题保持不变 · ${origin}`);
        } else if (key.return) {
          const chosen = THEMES[themeDialogIndexRef.current] ?? THEMES[0]!;
          show(chosen.id);
          setConfig({ ...config, theme: chosen.id });
          void saveTheme(config.home, chosen.id).catch(() => undefined);
          setNotice(themeSavedNotice(chosen));
        } else {
          return;
        }
        themeDialogOriginRef.current = null;
        setDialog(null);
        setDialogQuery("");
        return;
      }
      if (dialog.type === "info" && dialog.title?.startsWith("Codex 用量") && character.toLowerCase() === "r") {
        void handleSlashCommand("/usage", "reset", "/usage reset", runMeshAction);
        return;
      }
      if (dialog.type === "diff" || dialog.type === "verify" || dialog.type === "info") {
        if (key.escape || key.return) {
          statusAbortRef.current?.abort();
          statusAbortRef.current = null;
          setDialog(null);
          setDialogQuery("");
        } else if (dialog.type === "info") dialogInput.current?.(character, key);
        return;
      }
      if (dialog.type === "codex-effort") {
        const model = config.models.find((item) => item.id === dialog.modelId);
        const efforts = CODEX_EFFORTS.filter((item) => item.value !== "ultra" || model?.model !== "gpt-6-luna");
        if (key.upArrow || key.downArrow) {
          const delta = key.upArrow ? -1 : 1;
          setDialog(current => current?.type === "codex-effort"
            ? { ...current, index: (current.index + delta + efforts.length) % efforts.length } : current);
        }
        else if (key.escape || key.leftArrow) {
          setDialog({ ...dialog, type: "models", index: dialog.modelIndex ?? 0 });
          setDialogQuery(dialog.modelQuery ?? "");
        }
        else if (key.return) {
          const selected = efforts[dialog.index];
          if (model && selected) switchModel({ ...model, reasoningEffort: selected.value });
          setDialog(null);
        }
        return;
      }
      if (dialog.type === "provider-auth" || dialog.type === "provider-add" || dialog.type === "relay-login") {
        dialogInput.current?.(character, key);
        return;
      }
      if ((dialog.type === "model-providers" || dialog.type === "models") && key.ctrl && character.toLowerCase() === "n") {
        if (running) { setNotice("请等待当前任务完成后再添加 provider。"); return; }
        setDialog({
          type: "provider-add",
          index: 0,
          parentIndex: dialog.type === "model-providers" ? dialog.index : dialog.parentIndex,
          parentQuery: dialog.type === "model-providers" ? dialogQuery : dialog.parentQuery,
          modelIndex: dialog.type === "models" ? dialog.index : undefined,
          modelQuery: dialog.type === "models" ? dialogQuery : undefined,
        });
        setDialogQuery("");
        return;
      }
      if ((dialog.type === "model-providers" || dialog.type === "models") && key.ctrl && character.toLowerCase() === "a") {
        const provider = dialog.type === "models" ? dialog.provider : providerRows[dialog.index]?.key;
        if (!provider) return;
        if (running) { setNotice("请等待当前任务完成后再修改 provider 鉴权。"); return; }
        setDialog({ ...dialog, type: "provider-auth", provider,
          modelIndex: dialog.type === "models" ? dialog.index : undefined,
          modelQuery: dialog.type === "models" ? dialogQuery : undefined,
          parentIndex: dialog.type === "model-providers" ? dialog.index : dialog.parentIndex,
          parentQuery: dialog.type === "model-providers" ? dialogQuery : dialog.parentQuery });
        setDialogQuery("");
        return;
      }
      const needle = dialogQuery.trim().toLowerCase();
      const visibleSessions = sessionChoices(sessions, sessionRef.current.id, needle);
      const visibleCount = dialog.type === "model-providers" ? providerRows.length
        : dialog.type === "models" ? modelRows.length : dialog.type === "sessions" ? visibleSessions.length : 1;
      if (dialog.type === "models" && (key.escape || key.leftArrow)) {
        setDialog({ type: "model-providers", index: dialog.parentIndex ?? 0 });
        setDialogQuery(dialog.parentQuery ?? "");
        return;
      }
      const count = Math.max(1, visibleCount);
      if (key.upArrow) setDialog({ ...dialog, index: (dialog.index - 1 + count) % count });
      else if (key.downArrow) setDialog({ ...dialog, index: (dialog.index + 1) % count });
      else if (key.escape) { setDialog(null); setDialogQuery(""); }
      else if (key.return) {
        if (dialog.type === "model-providers") {
          const provider = providerRows[dialog.index]?.key;
          if (!provider) return;
          const models = config.models.filter(item => item.provider === provider);
          setDialog({ type: "models", provider, index: Math.max(0, models.findIndex(item => item.id === config.model.id)),
            parentIndex: dialog.index, parentQuery: dialogQuery });
          setDialogQuery("");
          return;
        }
        if (dialog.type === "models") {
          const target = config.models.find(item => item.id === modelRows[dialog.index]?.key);
          if (!target) return;
          if (target?.api === "codex") {
            const efforts = CODEX_EFFORTS.filter((item) => item.value !== "ultra" || target.model !== "gpt-6-luna");
            setDialog({ ...dialog, type: "codex-effort", index: Math.max(0, efforts.findIndex((item) => item.value === target.reasoningEffort)),
              modelId: target.id, modelIndex: dialog.index, modelQuery: dialogQuery });
            setDialogQuery("");
            return;
          }
          if (target) switchModel(target);
        } else {
          const record = visibleSessions[dialog.index];
          if (record) {
            sessionRef.current = record;
            setMessages(record.messages);
            setShowMesh(false);
            setScrollOffset(0);
            setExecutionLog(toolHistory(record.messages, record.edits));
            setPendingInputs([...(record.pendingInputs ?? [])]);
            setInputHistory(historyFromSession(record));
            setHistoryIndex(null);
            draftBackupRef.current = "";
            restoreRunner(record);
            setNotice(`Opened ${record.title}${record.pendingInputs?.length ? ui` · ${record.pendingInputs.length} pending` : ""}`);
            void workspaceDiff(config.workspace).then(setDiff);
          }
        }
        setDialog(null);
        setDialogQuery("");
      } else if (key.backspace || key.delete) {
        setDialogQuery((current) => current.slice(0, -1));
        setDialog({ ...dialog, index: 0 });
      } else if (character && !key.ctrl && !key.meta && character.length === 1 && /[\p{L}\p{N} _./:-]/u.test(character)) {
        setDialogQuery((current) => `${current}${character}`.slice(0, 40));
        setDialog({ ...dialog, index: 0 });
      }
      return;
    }
    // Copy shortcuts never interrupt a run. Esc owns cancellation below.
    if (!dialog && !approval && key.ctrl && (character === "c" || character === "\u0003")) {
      if (!copySelection(selectionRef.current)) void copyLastToClipboard();
      return;
    }
    if (!dialog && !approval && key.ctrl && character.toLowerCase() === "y") {
      void copyLastToClipboard();
      return;
    }
    if (!dialog && !approval && key.ctrl && character.toLowerCase() === "d") {
      void (async () => {
        await save();
        runnerRef.current.close();
        exit();
      })();
      return;
    }
    const commandOptions = commandMatches(input);
    const argumentOptions = argumentMatches(input);
    const completionCount = commandOptions.length || argumentOptions.length;
    if (!dialog && !approval && historyIndex === null && completionCount && (key.upArrow || key.downArrow)
      && layoutInput(input, input.length, inputWidth, inputMaxRows).total === 1) {
      setCommandIndex((current) => (current + (key.upArrow ? -1 : 1) + completionCount) % completionCount);
      return;
    }
    if (!dialog && !approval && key.upArrow) {
      // Once recall starts, wrapped and multi-line entries remain navigable.
      if ((historyIndex === null && layoutInput(input, input.length, inputWidth, inputMaxRows).total > 1) || !inputHistory.length) return;
      const recalled = recallUp(inputHistory, historyIndex, input, draftBackupRef.current);
      draftBackupRef.current = recalled.draft;
      setHistoryIndex(recalled.index);
      setInput(stripMouseReports(recalled.input));
      return;
    }
    if (!dialog && !approval && key.downArrow) {
      if (historyIndex === null) return;
      const recalled = recallDown(inputHistory, historyIndex, draftBackupRef.current);
      if (!recalled.input && recalled.index !== null) return;
      draftBackupRef.current = recalled.draft;
      setHistoryIndex(recalled.index);
      setInput(stripMouseReports(recalled.input));
      return;
    }
    if (running && key.escape) {
      abortRef.current?.abort(new Error("cancelled by user"));
      stopComputerControl();
      return;
    }
    if (!running && key.escape && !dialog && !approval) {
      // Idle Esc is the "undo this instruction" key: the first press clears a
      // half-typed composer, a second one brings the text back, so a wrong
      // start never costs a retyped paragraph.
      if (input) clearInput();
      else if (clearedDraftRef.current) restoreInput();
      return;
    }
    if (!running && key.tab && key.shift) {
      const next = MODES[(MODES.indexOf(mode) + 1) % MODES.length]!;
      switchMode(next);
      return;
    }
    if (key.ctrl && character === "p") { openModels(); return; }
    if (!running && key.ctrl && character === "o") { setDialogQuery(""); void openSessions(); return; }
    if (key.tab && !key.shift && commandOptions.length) {
      const match = commandOptions[Math.min(commandIndex, commandOptions.length - 1)];
      if (match) {
        setInput(input.toLowerCase() === match[0] && COMMAND_USAGE[match[0]] ? `${match[0]} ` : match[0]);
        setCommandIndex(0);
      }
      return;
    }
    if (key.tab && !key.shift && argumentOptions.length) {
      const option = argumentOptions[Math.min(commandIndex, argumentOptions.length - 1)];
      if (option) setInput(input.replace(/\S*$/u, option));
      setCommandIndex(0);
      return;
    }
    if (!chat && !running && key.tab && atToken(input) !== null) {
      const token = atToken(input) ?? "";
      const match = workspaceFiles.find((file) => file.toLowerCase().startsWith(token.toLowerCase()))
        ?? workspaceFiles.find((file) => file.toLowerCase().includes(token.toLowerCase()));
      if (match) setInput(completeMention(input, match));
      return;
    }
  };
  // Keep Ink subscribed while renders update the handler's current state.
  const inputHandlerRef = useRef(handleInput);
  inputHandlerRef.current = handleInput;
  useInput(useCallback<Parameters<typeof useInput>[0]>((character, key) => {
    inputHandlerRef.current(character, key);
  }, []));

  const dialogNeedle = dialogQuery.trim().toLowerCase();
  const filterDialogRows = <T extends { title: string; detail: string }>(items: T[]): T[] =>
    dialogNeedle ? items.filter((item) => `${item.title} ${item.detail}`.toLowerCase().includes(dialogNeedle)) : items;
  const sessionRows = dialog?.type === "sessions" ? sessionChoices(sessions, sessionRef.current.id, dialogQuery).map((record, index) => ({
    key: record.id, title: record.title, project: record.project,
    color: sessionColor(index, activeTheme().mode),
    date: record.updatedAt.slice(0, 16).replace("T", " "),
    turns: countConversationTurns(record.messages),
    detail: `${record.project} · ${record.updatedAt.slice(0, 16).replace("T", " ")}`,
  })) : [];
  const providerRows = dialog?.type === "model-providers" ? filterDialogRows(modelProviders) : [];
  const modelRows = dialog?.type === "models" ? filterDialogRows(config.models.filter(model => model.provider === dialog.provider).map((model) => ({ key: model.id, title: model.name,
    detail: `${model.id}${model.provider === "opencode-zen" && !model.apiKey && !isZenFreeModel(model) ? ui` · 需连接 Zen / 设置 OPENCODE_ZEN_API_KEY` : ""}${model.reasoningEffort ? ui` · ${model.reasoningEffort}` : ""}` }))) : [];
  const rows = terminalSize.rows;
  const planWidth = terminalSize.columns < 110 ? 25 : 34;
  const planCells = planWidth - 4;
  // Each view has one ordered stream for its conversation and execution rows.
  const streamTextWidth = transcriptSize.width || Math.max(20, terminalSize.columns - (showPlan ? planWidth : 0) - 10);
  // Remote activity has its own view. Background traffic must never displace
  // the local prompt, streaming answer, or final response.
  const focusedJob = focusedJobId ? meshRows.find((row) => row.job.id === focusedJobId)?.job : undefined;
  const focusedRecords = focusedJobId ? meshStreamsRef.current.get(focusedJobId) : undefined;
  const focusedActive = Boolean(focusedJob && ACTIVE_JOB_STATUS.has(focusedJob.status));
  const localPhoneJob = meshRows.find(({ job }) => job.source === config.mesh.nodeName
    && job.target === config.mesh.nodeName && ACTIVE_JOB_STATUS.has(job.status))?.job;
  const localPhoneRecords = localPhoneJob ? meshStreamsRef.current.get(localPhoneJob.id) : undefined;
  const localPhonePhase = useMemo(() => localPhoneJob && localPhoneRecords?.length
    ? jobPhase(localPhoneRecords) : null, [localPhoneJob?.id, localPhoneRecords, meshStreamRevision]);
  const remoteBlocks = useMemo(() => {
    if (!focusedJob) return [];
    return jobBlocks(focusedJob, focusedRecords ?? [], {
      expanded: showDetails, width: streamTextWidth, localNode: config.mesh.nodeName,
    });
  }, [focusedJob, focusedRecords, meshStreamRevision, showDetails, streamTextWidth, config.mesh.nodeName]);
  const meshChatBlocks = useMemo(() => chatBlocks(meshChats, config.mesh.nodeName, streamTextWidth), [meshChats, config.mesh.nodeName, streamTextWidth]);
  const remotePhase = useMemo(() => {
    if (!focusedActive || !focusedRecords?.length) return undefined;
    return jobPhase(focusedRecords) ?? undefined;
  }, [focusedActive, focusedRecords, meshStreamRevision]);
  // Streaming changes only the tail. Keep committed Markdown and edit rows
  // prepared until their source, detail mode or terminal width changes.
  const localHistoryBlocks = useMemo(() => buildTranscript(messages, {
    expanded: showDetails,
    width: streamTextWidth,
    edits: sessionRef.current.edits,
    executions: executionLog,
    concise,
    notes: activity.map(({ id, text, tone, at, after }) => ({ id, text, tone, at, after })),
  }), [messages, executionLog, showDetails, streamTextWidth, activity, concise]);
  const historyBlocks = useMemo(() => showMesh ? [...meshChatBlocks, ...remoteBlocks] : localHistoryBlocks,
    [showMesh, meshChatBlocks, remoteBlocks, localHistoryBlocks]);
  const tailBlocks = useMemo(() => {
    if (showMesh) return [];
    if (remoteSession?.running && remoteSession.session.id === sessionRef.current.id) {
      return jobBlocks({ id: remoteSession.jobId!, source: config.mesh.nodeName, target: config.mesh.nodeName, status: "working", instruction: "" }, remoteSession.events, { expanded: showDetails, width: streamTextWidth, localNode: config.mesh.nodeName }).slice(1);
    }
    const blocks: TranscriptBlock[] = [];
    if (pendingInputs.length) {
      for (const item of pendingInputs) {
        blocks.push({
          id: `pending-${item.id}`, kind: "note", tone: "accent", lines: 1,
          text: ui`${item.delivery === "queue" ? ui`⧉ 排队` : ui`→ 补充`} · ${fitCells(item.content, 200, ui`…`)}${running ? ui` · 下一边界生效` : ""}`,
        });
      }
    }
    // The viewport uses exact wrapped rows, so the draft needs no height estimate.
    if (draft) blocks.push({ id: "streaming", kind: "assistant", text: draft, lines: 1 });
    if (!running && runOutcome) blocks.push(outcomeNote(runOutcome));
    return blocks;
  }, [showMesh, streamTextWidth, pendingInputs, running, draft, runOutcome, remoteSession, showDetails, config.mesh.nodeName]);
  // The viewport is the pane between the app header and the composer; the
  // scrollbar and the wheel both work in this one line space.
  const scrollTrackHeight = Math.max(1, transcriptSize.height || rows - 12);
  const layoutTranscript = useMemo(() => createTranscriptLayout(), []);
  const renderedLines = useMemo(() => layoutTranscript(historyBlocks, tailBlocks, streamTextWidth), [layoutTranscript, historyBlocks, tailBlocks, streamTextWidth]);
  const scrollLayout = JSON.stringify([showDetails, streamTextWidth, showMesh, focusedJobId, sessionRef.current.id]);
  const streamView = transcriptWindow(scrollPosition.current, renderedLines.length, scrollTrackHeight, scrollLayout);
  // Save the clamped position without scheduling a second frame. While reading
  // history, incoming rows have already been accounted for in this paint.
  useLayoutEffect(() => {
    scrollPosition.current = { total: streamView.total, layout: scrollLayout, offset: streamView.offset };
  });
  const visibleRows = useMemo(() => renderedLines.slice(streamView.start, streamView.end).map((line, index) => {
    const span = selectionSpan(line.text, streamView.start + index, selection);
    return <Box key={line.id} height={1} flexShrink={0}>
      <TranscriptLineView line={line} selection={span} themeRevision={themeRevision} />
    </Box>;
  }), [renderedLines, streamView.start, streamView.end, selection, themeRevision]);
  const scrollBar = useMemo(() => <ScrollBar window={streamView} height={scrollTrackHeight}
    measureRef={node => { barNodeRef.current = node as LayoutNode | null; }} />,
    [streamView.total, streamView.offset, scrollTrackHeight, themeRevision]);
  // Snapshot for the mouse handler: which physical rows are on screen, so a
  // drag can be mapped back to line/column offsets.
  selectionRowsRef.current = { first: streamView.start, visible: visibleRows.length, lines: renderedLines };
  const scrolledBack = streamView.offset > 0;
  const sessionTurns = useMemo(() => countConversationTurns(messages), [messages]);
  streamMetricsRef.current = { totalLines: streamView.total, viewport: scrollTrackHeight };
  // Measured after layout so the hit test follows the real rendering rather
  // than a duplicated layout constant that silently drifts.
  const barPosition = absolutePosition(barNodeRef.current);
  if (barPosition) barGeometryRef.current = { x: barPosition.left + 1, top: barPosition.top };
  // Two columns of padding on either side, then the border and inner padding.
  const dialogWidth = Math.max(1, terminalSize.columns - 8);
  const infoLines = useMemo(() => {
    if (dialog?.type !== "info") return [];
    const content = dialog.content ?? "";
    // Reflow plain help/status text, but keep clickable URLs intact for hit testing.
    return dialog.wrapLines ? layoutInput(content, 0, dialogWidth, rows).rows.map(row => row.text)
      : content.split("\n", 200);
  }, [dialog, dialogWidth, rows]);
  infoDialogLinesRef.current = infoLines;
  const verificationStatus = useMemo(() => planVerificationStatus(messages), [messages]);
  const taskPlan = verificationStatus.plan;
  const remotePlan = useMemo(() => focusedRecords?.length ? jobPlan(focusedRecords) : undefined, [focusedRecords, meshStreamRevision]);
  const remotePlanOwner = showMesh && remotePlan && focusedJob
    ? (focusedJob.source === config.mesh.nodeName ? ui`📤 ${focusedJob.target}` : ui`📥 ${focusedJob.source}`)
    : "";
  const panelPlan = showMesh ? remotePlan : taskPlan;
  const verifications = useMemo(() => readVerifications(messages), [messages]);
  const lastVerification = verifications.at(-1);
  const pendingCount = pendingInputs.length;
  // Rows for the /pending dialog: the same list the status line counts.
  const pendingRows = pendingInputs.map((item, index) => ({
    key: item.id,
    title: `${index + 1}. ${oneLine(item.content, 48)}`,
    detail: item.delivery === "queue" ? ui`排队任务 · 当前任务完成后执行` : ui`补充指令 · 下一边界生效`,
  }));
  const mcpRows = mcpEntries.map((entry) => ({
    key: entry.name,
    title: `${mcpConfirm === entry.name ? "确认删除？" : entry.name}${entry.enabled ? "" : "（停用）"}`,
    detail: ui`${describeMcpTransport(entry)} · ${entry.scope === "project" ? "项目配置" : "全局配置"} · ${uiLabel(describeMcpFlags(entry))}${mcpProbe[entry.name] ? ui` · ${mcpProbe[entry.name]}` : ""}`,
    color: entry.enabled ? theme.accent : theme.dim,
  }));
  const hasActivity = historyBlocks.length + tailBlocks.length > 0 || (showMesh ? focusedActive : running);
  const meshActiveCount = meshRows.filter(({ job }) => ACTIVE_JOB_STATUS.has(job.status)).length;
  const defaultNotice = "Describe a goal, ask a question, or type / for commands.";
  const contextTokens = useMemo(() => estimateMessagesTokens(messages), [messages]);
  const contextWindow = config.contextWindow ?? 128_000;
  const contextPct = Math.max(1, Math.min(99, Math.round((contextTokens / Math.max(1, contextWindow)) * 100)));
  const inputLines = useMemo(() => input.split("\n").length, [input]);
  const respondingLine = useMemo(() => currentStreamLine(draft), [draft]);
  // The composer owns a bounded slice of the screen: an unbounded box used to
  // push the cursor off the top of the terminal on a long paste.
  const inputMaxRows = Math.max(3, Math.min(12, Math.floor(rows / 3)));
  const inputIndent = (running ? 1 : modeLabel(displayMode).length) + 3;
  const inputWidth = Math.max(1, terminalSize.columns - 4 - inputIndent - (inputLines > 1 ? String(inputLines).length + 7 : 1));
  // Header (4), view switcher (1), bottom padding (1), composer padding and footer (3), cursor (1).
  const inputHeight = useMemo(() => input.length && (dialog || input.startsWith("/"))
    ? Math.min(inputMaxRows, layoutInput(input, 0, inputWidth, inputMaxRows).total) : 1, [input, inputWidth, inputMaxRows, Boolean(dialog)]);
  const menuHeight = rows - 10 - inputHeight - Number(notice !== defaultNotice) - Number(Boolean(relayNotice));
  const modelMenuHeight = menuHeight - 1;

  return (
    // One row is reserved for the cursor line. A frame exactly `rows` tall makes
    // Ink treat the output as fullscreen and emit ESC[2J/ESC[3J before every
    // repaint, which erases the screen on each keystroke and shows up as flicker.
    <Box flexDirection="column" height={Math.max(1, rows - 1)} backgroundColor={theme.background}>
      <Header config={config} mode={chat ? "chat" : activeMode} sessionTitle={sessionRef.current.title} mesh={mesh} computerOn={computerOn} columns={terminalSize.columns} />
      <Box height={1} flexShrink={0} paddingX={2} overflow="hidden">
        <Text color={showMesh ? theme.accent : theme.muted} wrap="truncate-end">
          {jobQuestions.count > 0 && !questionRequest?.jobId ? ui`/questions · 手机/网页待回答 ${jobQuestions.count} | ` : ""}
          {showMesh ? "Mesh | /mesh: Local" : "Local | /mesh: Mesh"}
          {mesh ? ` | ${meshActiveCount} active, ${meshChats.length} messages` : ""}
          {!showMesh && localPhoneJob ? ui` | 📱 手机任务 ${oneLine(localPhonePhase?.detail || localPhoneJob.status, 50)}` : ""}
          {!showMesh && meshChats[0] ? ` | ${meshChats[0].from}: ${oneLine(meshChats[0].text, 60)}` : ""}
        </Text>
      </Box>
      <Box flexDirection="row" flexGrow={1} flexBasis={0} overflow="hidden">
      <Box
        flexDirection="column"
        flexGrow={1}
        flexBasis={0}
        overflow="hidden"
        paddingX={2}
        paddingBottom={1}
        justifyContent={dialog ? "flex-start" : "flex-end"}
      >
        {dialog?.type === "model-providers" ? <SelectDialog width={dialogWidth} height={modelMenuHeight} title="Model providers" rows={providerRows} index={Math.min(dialog.index, Math.max(0, providerRows.length - 1))} query={dialogQuery} activeKey={config.model.provider} /> : null}
        {dialog?.type === "models" ? <SelectDialog width={dialogWidth} height={modelMenuHeight} title={ui`Models · ${dialog.provider ?? ""}`} rows={modelRows} index={Math.min(dialog.index, Math.max(0, modelRows.length - 1))} query={dialogQuery} activeKey={config.model.id} back /> : null}
        {dialog?.type === "codex-effort" ? <SelectDialog width={dialogWidth} height={menuHeight} title={ui`Reasoning · ${config.models.find((item) => item.id === dialog.modelId)?.name ?? "Codex"}`} rows={CODEX_EFFORTS.filter((item) => item.value !== "ultra" || config.models.find((model) => model.id === dialog.modelId)?.model !== "gpt-6-luna").map((item) => ({ key: item.value ?? "default", title: item.title, detail: item.detail }))} index={dialog.index} back /> : null}
        {dialog?.type === "model-providers" || dialog?.type === "models" ? <Text color={theme.yellow} wrap="truncate-end">{terminalSize.columns < 76 ? ui`Ctrl+A 鉴权 · Ctrl+N 新增服务商` : ui`Ctrl+A 配置所选 provider 鉴权 · Ctrl+N 新增服务商（自动读取模型列表）`}</Text> : null}
        {dialog?.type === "provider-add" ? <ProviderAddDialog inputRef={dialogInput} home={config.home} workspace={config.workspace}
          onClose={() => {
            setDialog({ ...dialog, type: dialog.modelIndex === undefined ? "model-providers" : "models",
              index: dialog.modelIndex ?? dialog.parentIndex ?? 0 });
            setDialogQuery(dialog.modelIndex === undefined ? dialog.parentQuery ?? "" : dialog.modelQuery ?? "");
          }}
          onAdded={result => {
            const reloaded = loadConfig({ workspace: config.workspace, home: config.home });
            const models = refreshModelCatalogModels(reloaded);
            const nextConfig = { ...config, models, model: models.find(model => model.id === config.model.id) ?? models.find(model => model.provider === result.provider) ?? config.model };
            setConfig(nextConfig);
            swapRunner(nextConfig);
            const index = [...new Set(models.map(model => model.provider))].indexOf(result.provider);
            setDialog({ type: "model-providers", index: Math.max(0, index) });
            setDialogQuery("");
            setNotice(result.warning
              ? `服务商 ${result.provider} 已添加（${result.warning}）`
              : result.discovered
                ? ui`服务商 ${result.provider} 已添加 · 读取到 ${result.models.length} 个模型并刷新列表`
                : ui`服务商 ${result.provider} 已添加 · 保存 ${result.models.length} 个模型名`);
          }} /> : null}
        {dialog?.type === "provider-auth" && dialog.provider ? <ProviderAuthDialog inputRef={dialogInput} home={config.home} provider={dialog.provider}
          baseUrl={config.models.find(model => model.provider === dialog.provider)?.baseUrl ?? ""}
          configured={config.models.some(model => model.provider === dialog.provider && Boolean(model.apiKey))}
          onClose={() => {
            setDialog({ ...dialog, type: dialog.modelIndex === undefined ? "model-providers" : "models",
              index: dialog.modelIndex ?? dialog.parentIndex ?? 0 });
            setDialogQuery(dialog.modelIndex === undefined ? dialog.parentQuery ?? "" : dialog.modelQuery ?? "");
          }}
          onChanged={() => {
            // Rebind from disk instead of copying a key to every model by name.
            const { models, providerEndpoints } = loadConfig({ home: config.home, workspace: config.workspace, model: config.model.id });
            const nextConfig = { ...config, models, providerEndpoints, model: models.find(model => model.id === config.model.id) ?? models[0]! };
            setConfig(nextConfig);
            swapRunner(nextConfig);
            setNotice(`Provider ${dialog.provider} 鉴权已更新`);
          }} /> : null}
        {dialog?.type === "relay-login" ? <RelayLoginDialog inputRef={dialogInput} home={config.home} relayUrl={dialog.relayUrl}
          onClose={() => setDialog(null)}
          onSaved={result => {
            setConfig(current => ({ ...current, remote: {
              ...current.remote, enabled: true, relayUrl: result.relayUrl,
              deviceTokenEnv: result.envKey, nodeTokenFile: result.envPath,
            } }));
            setNotice(ui`中继账户已登录：${result.email} · 设备令牌已保存 · 重新启动 luban 后自动接入`);
          }} /> : null}
        {dialog?.type === "sessions" ? <SelectDialog width={dialogWidth} height={menuHeight} title="Sessions" rows={sessionRows} index={Math.min(dialog.index, Math.max(0, sessionRows.length - 1))} query={dialogQuery} /> : null}
        {dialog?.type === "pending" ? <SelectDialog width={dialogWidth} height={menuHeight} title={ui`Pending · Enter 撤回`} rows={pendingRows} index={Math.min(dialog.index, Math.max(0, pendingRows.length - 1))} /> : null}
        {dialog?.type === "mcp" ? <SelectDialog width={dialogWidth} height={menuHeight} title={ui`MCP · Enter 试连 · e 启停 · t 信任 · x 删除`} rows={mcpRows} index={Math.min(dialog.index, Math.max(0, mcpRows.length - 1))} /> : null}
        {dialog?.type === "diff" ? <DiffDialog diff={diff} /> : null}
        {dialog?.type === "verify" ? <VerifyDialog records={verifications} gate={verificationStatus} /> : null}
        {dialog?.type === "info" ? <InfoDialog key={dialog.title} title={dialog.title ?? "结果"} lines={infoLines} width={dialogWidth} height={menuHeight}
          inputRef={dialogInput} loading={dialog.loading} measureLine={measureInfoLine} /> : null}
        {dialog?.type === "codex-reset" ? <ResetDialog content={dialog.content ?? ""} /> : null}
        {dialog?.type === "theme" ? <ThemeDialog index={dialog.index} width={dialogWidth} height={menuHeight} preview={rows >= 36 && terminalSize.columns >= 80} /> : null}
        {dialog?.type === "export" ? <ExportDialog value={dialogQuery} defaultName={defaultExportFilename(config.project, sessionRef.current.id)} dest={expandExportPath(dialogQuery, config.project, sessionRef.current.id, config.workspace)} /> : null}
        {/* Everything the agent produced is one chain: prose, tool calls, edits
            and notes in the order they happened, scrolled as a single list. */}
        {!dialog ? <Box ref={transcriptNode} flexDirection="column" flexGrow={1} flexBasis={0} overflow="hidden" justifyContent="flex-end">
          {hasActivity ? visibleRows : showMesh
            ? <Text color={theme.dim}>No mesh activity. /mesh returns to the local conversation.</Text>
            : <Welcome config={config} mesh={mesh} width={transcriptSize.width || terminalSize.columns - 6} height={scrollTrackHeight} />}
        </Box> : null}
        {!dialog && rows >= 28 && terminalSize.columns >= 80 && (showMesh ? focusedActive : running) ? <SkinLoading /> : null}
        {!dialog && !showMesh && running && livePhase ? (
          <ThinkingLine
            phase={livePhase}
            callIndex={callIndex}
            reasoning={thinkingLine}
            responding={respondingLine}
            status={status}
            startedAt={thinkingStartedRef.current}
            lastOutputAt={lastOutputRef.current}
            characters={thinkingChars}
          />
        ) : null}
        {/* Remote work reports the same way, so a task running on another node
            is as legible as one running here. */}
        {!dialog && showMesh && remotePhase && focusedJob ? (
          <ThinkingLine
            prefix={focusedJob.source === config.mesh.nodeName ? ui`📤 ${focusedJob.target}` : ui`📥 ${focusedJob.source}`}
            phase={{ kind: remotePhase.kind, detail: remotePhase.detail, since: Date.now() - remotePhase.stepSeconds * 1_000 }}
            callIndex={remotePhase.modelCalls}
            reasoning={remotePhase.kind === "reasoning" ? remotePhase.detail : ""}
            responding={remotePhase.kind === "responding" ? remotePhase.detail : ""}
            status={remotePhase.kind === "waiting" ? remotePhase.detail : ""}
            startedAt={focusedJob.created_at * 1_000}
            lastOutputAt={Date.now() - remotePhase.silentSeconds * 1_000}
            characters={0}
          />
        ) : null}
      </Box>
      {!dialog ? scrollBar : null}
      {showPlan && !concise && !dialog && (panelPlan || (showMesh ? focusedActive : running)) ? (
        <Box flexDirection="column" width={planWidth} marginLeft={1} paddingX={1} borderStyle="single" borderColor={theme.border} flexShrink={0} overflow="hidden">
          <Text color={theme.accent} bold>{remotePlanOwner ? oneLine(ui`Task plan · ${remotePlanOwner}`, planCells) : "Task plan"}</Text>
          {/* A remote job's plan is rebuilt from its update_plan call, so a task
              running elsewhere shows its steps here exactly like a local one. */}
          {!panelPlan ? <Text color={theme.dim}>{ui`Agent 正在制定计划…`}</Text> : null}
          {panelPlan?.plan.map((item) => <Text key={item.step} wrap="truncate-end" color={item.status === "completed" ? theme.green : item.status === "in_progress" ? theme.accent : theme.muted}>{item.status === "completed" ? ui`✓` : item.status === "in_progress" ? ui`→` : ui`○`} {oneLine(item.step, planCells - 2)}</Text>)}
          <Text wrap="truncate-end">
            <Text color={verificationStatus.verified ? theme.green : theme.yellow} bold>{verificationStatus.verified ? ui`✓ 已验证` : ui`○ 未验证`}</Text>
            <Text color={theme.dim}>{planWidth < 34 ? `  /verify ${verifications.length}` : ui`  ${verifications.length} 条记录 · /verify`}</Text>
          </Text>
          {lastVerification
            ? <Text color={lastVerification.status === "passed" ? theme.green : theme.red} wrap="truncate-end">{lastVerification.status === "passed" ? ui`✓` : ui`✗`} {oneLine(lastVerification.command, planCells - 2)}</Text>
            : <Text color={theme.dim}>尚无验证记录</Text>}
        </Box>
      ) : null}
      </Box>
      {approval ? (
        <Box flexDirection="column" backgroundColor={theme.panel} paddingX={2} paddingY={1} flexShrink={0}>
          <Text color={theme.primary} bold>{ui`Permission required · ${approval.tool.risk}`}</Text>
          {approval.tool.approvalReason ? <Text color={theme.yellow}>{approval.tool.approvalReason}</Text> : null}
          {approval.tool.name !== "model_consent" && <Text><Text color={theme.accent}>{toolLabel(approval.tool.name)}</Text><Text color={theme.muted}>  {summarizeToolArgs(approval.tool.name, approval.args)}</Text></Text>}
          {approval.tool.approvalOnceOnly && typeof approval.args.command === "string" ? <ApprovalCommand key={String(approval.args.command)} command={String(approval.args.command ?? "")} width={Math.max(1, terminalSize.columns - 4)} height={Math.max(1, Math.min(6, rows - 17))} /> : null}
          {typeof approval.args.path === "string" ? <Text color={theme.dim} wrap="truncate-end">{ui`path · ${fitCells(approval.args.path, terminalSize.columns - 11, ui`…`, true)}`}</Text> : null}
          {typeof approval.args.old_text === "string" || typeof approval.args.new_text === "string" || typeof approval.args.content === "string" ? (
            <Box flexDirection="column" marginTop={1}>
              <Text color={theme.dim}>{ui`preview · 红删绿增（最多 6 行）`}</Text>
              {String(approval.args.old_text ?? "").split("\n").slice(0, 3).filter(Boolean).map((line, index) => <Text key={`del-${index}`} color={theme.red} wrap="truncate-end">{ui`− `}{fitCells(line, terminalSize.columns - 6, ui`…`)}</Text>)}
              {String(approval.args.new_text ?? approval.args.content ?? "").split("\n").slice(0, 3).filter(Boolean).map((line, index) => <Text key={`add-${index}`} color={theme.green} wrap="truncate-end">+ {fitCells(line, terminalSize.columns - 6, ui`…`)}</Text>)}
            </Box>
          ) : null}
          <Text>
            <Text color={theme.primary}>y</Text><Text color={theme.muted}>{approval.tool.name === "model_consent" ? " 同意本进程在此工作区使用该地址   " : approval.tool.name === "personal_permissions" ? " 同意并保存到个人配置   " : " 允许一次   "}</Text>
            {approval.tool.canRememberModel && <><Text color={theme.primary}>r</Text><Text color={theme.accent}> 同意并记住此工作区的地址   </Text></>}
            {!approval.tool.approvalOnceOnly ? <><Text color={theme.primary}>t</Text><Text color={theme.muted}> 本任务信任该工具   </Text>
            <Text color={theme.primary}>a</Text><Text color={theme.accent}> 本次会话不再询问</Text><Text color={theme.muted}>   </Text></> : null}
            <Text color={theme.primary}>n</Text><Text color={theme.muted}> 拒绝</Text>
          </Text>
        </Box>
      ) : null}
      {questionRequest ? (
        <Box flexDirection="column" backgroundColor={theme.panel} paddingX={2} paddingY={1} flexShrink={0}>
          <Text color={theme.primary} bold wrap="truncate-end">{questionRequest.jobId
            ? ui`手机/网页任务 · ${questionRequest.jobId} · ${jobQuestions.count} 个待回答` : "luban 需要你的选择"}</Text>
          <Text>{questionRequest.question.question}</Text>
          {questionRequest.question.options.map((option, index) => (
            <Box key={option.label} ref={(node) => { questionOptionNodesRef.current[index] = node as LayoutNode | null; }} width="100%">
              <Text><Text color={theme.accent}>{index + 1}. {option.label}</Text><Text color={theme.muted}>{option.description ? ui` — ${option.description}` : ""}</Text></Text>
            </Box>
          ))}
          <Text color={theme.dim}>点击选项或按数字选择，也可输入自己的答案并回车；{questionRequest.jobId ? "Esc 暂藏 · /questions 重开" : "Esc 跳过"}</Text>
          <TextArea value={questionDraft} onChange={setQuestionDraft}
            onSubmit={(value) => { if (value.trim()) questionRequest.resolve(value.trim()); }}
            focus={!menu} width={inputWidth} maxRows={3} placeholder={ui`其他答案…`} mouseGuard={mouseGuardRef.current}
            pasteRef={pasteRef} measureRef={node => { questionFieldRef.current = node as LayoutNode | null; }} />
        </Box>
      ) : null}
      {!dialog && !approval ? <CommandHints input={input} index={commandIndex} height={menuHeight} /> : null}
      {!dialog && !chat ? <AtHints input={input} files={workspaceFiles} /> : null}
      <Box flexDirection="column" backgroundColor={theme.panel} flexShrink={0}>
        <Box ref={inputPanelRef} backgroundColor={theme.element} paddingX={2} paddingY={1} alignItems="flex-start">
          {running ? <Spinner color={modeColor(displayMode)} /> : <Text color={modeColor(displayMode)} bold>{modeLabel(displayMode)}</Text>}
          <Text color={composerActive ? theme.accent : theme.dim}>{composerActive ? ui` ❯ ` : ui` · `}</Text>
          <TextArea
            value={input}
            historyActive={historyIndex !== null}
            onChange={(value) => { setInput(stripMouseReports(value)); setHistoryIndex(null); setCommandIndex(0); }}
            onSubmit={(value) => { void submit(value); }}
            focus={composerActive && !menu}
            pasteRef={composerActive ? pasteRef : undefined}
            placeholder={running ? ui`补充指令 · /queue 排队 · Esc 中断` : chat ? ui`Message luban… · Ctrl+J 换行` : ui`Message luban… · Ctrl+J 换行 · @ 文件`}
            width={inputWidth}
            maxRows={inputMaxRows}
            mouseGuard={mouseGuardRef.current}
            caret={caretRequest}
            onDismissDraft={dismissDraft}
            measureRef={(node) => { inputNodeRef.current = node as LayoutNode | null; }}
          />
          {inputLines > 1 ? <Text color={theme.dim}>{ui`  ⏎ ${inputLines}行`}</Text> : null}
        </Box>
        <StatusBar columns={terminalSize.columns} model={config.model.name} usage={usage} contextPct={contextPct}
          running={running} mouseMode={mouseMode} pendingCount={pendingCount}
          history={scrolledBack ? ui`历史 ${scrollPercent(streamView)}%${showMesh ? "" : ui` · 本会话 ${sessionTurns} 轮`} · ${streamView.atTop ? "已到最早" : "PgDn 下翻"}` : ""} />
        {relayNotice ? (
          /* Relay reconnects land here, not on the console: a console line makes
             Ink erase and repaint the whole frame, which flickers over ssh. */
          <Box paddingX={2} height={1} overflow="hidden" flexShrink={0}>
            <Text wrap="truncate-end">
              <Text color={theme.dim}>手机远控 </Text>
              <Text color={theme.muted}>{relayNotice}</Text>
            </Text>
          </Box>
        ) : null}
        {notice !== defaultNotice ? (
          /* Command feedback gets a row of its own: appended behind the tips it
             was pushed off the edge on any narrow terminal, which made a command
             like `/theme nord` look as if it had done nothing. */
          <Box paddingX={2} height={1} overflow="hidden" flexShrink={0}>
            <Text wrap="truncate-end">
              <Text color={theme.accent} bold>{ui`▸ `}</Text>
              <Text color={theme.muted}>{oneLine(notice, terminalSize.columns - 6)}</Text>
            </Text>
          </Box>
        ) : null}
      </Box>
      {menu ? <ContextMenu menu={menu} /> : null}
    </Box>
  );
}
