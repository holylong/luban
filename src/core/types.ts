import type { ProviderEndpoint } from "./model-catalog.js";

export type AgentMode = "auto" | "agent" | "ask";
export type WebJobMode = "edits" | "agent" | "read" | "chat" | "personal";
export type ApprovalDecision = "once" | "tool" | "always" | "deny" | "remember_model" | "task_directory";
export interface TaskDirectory { path: string; access: "read" | "write" | "shell" }
export type OutsidePolicy = "off" | "files" | "shell" | "both";
/** Specializations of the standard workspace assistant, not permissions. */
export type WorkspacePreset = "ptc" | "minimal" | "creator";

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface AttachedImage {
  /** Workspace-relative path, or the display name of a pasted/uploaded file. */
  path: string;
  mime: string;
  /** Server-assigned key in the workspace's private attachment directory. */
  uploadId?: string;
}

export interface ChatMessage {
  role: ChatRole;
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
  /** OpenAI-compatible reasoning retained for subsequent tool requests. */
  reasoning_content?: string;
  editPreview?: string;
  /** Image attachments resolved to model-native vision parts at transport. */
  images?: AttachedImage[];
}

export interface ModelRef {
  id: string;
  provider: string;
  model: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  api: "openai" | "anthropic" | "responses" | "codex";
  /** Native reasoning effort override; absent uses the provider/CLI default. */
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
  /** Override automatic reasoning-control detection for compatible gateways. */
  thinkingControl?: "qwen" | "thinking" | "reasoning-effort" | "adaptive" | "budget" | "none";
  /** Extra request headers a provider requires (e.g. OpenCode Go's session id). */
  headers?: Record<string, string>;
  capabilities: ModelCapabilities;
}

export interface ModelCapabilities {
  vision: boolean;
  thinking: boolean;
  tools: boolean;
  responses: boolean;
  /** Set false for reasoning models that reject an explicit temperature. */
  temperature?: boolean;
  /** Provider limit for one response; overrides the client's 128K ceiling. */
  maxOutputTokens?: number;
}

export interface MeshContact {
  name: string;
  host: string;
  port: number;
  udpPort: number;
  note: string;
}

export type SyncMode = "auto" | "git" | "chunk";
export type ConflictPolicy = "auto" | "both" | "source_wins" | "dest_wins";

export interface MeshSettings {
  enabled: boolean;
  nodeName: string;
  host: string;
  port: number;
  udpPort: number;
  capabilities: string[];
  contacts: MeshContact[];
  token: string;
  syncMode: SyncMode;
  chunkSize: number;
  syncIgnore: string[];
  conflictPolicy: ConflictPolicy;
  jobsDir: string;
  workspacesDir: string;
  projects: Record<string, string>;
  maxWorkers: number;
  jobTimeoutSeconds: number;
  queueTimeoutSeconds: number;
}

/**
 * A terminal palette is a bag of named colors, so a config file can override
 * individual keys of a built-in theme without pinning the whole scheme.
 */
export type ThemeColors = Record<string, string>;

export interface LubanConfig {
  /** Explicit session grant only. Never restored from a configuration file. */
  computerEnabled?: boolean;
  /** Only Creator bodies expose the global identity editor. */
  creatorIdentity?: boolean;
  home: string;
  /** Opt-in private raw HTTP interaction capture; absent is disabled. */
  interactionLog?: { enabled: boolean };
  workspace: string;
  project: string;
  /** Terminal color scheme id or alias; see `src/ui/theme.ts` for the catalog. */
  theme: string;
  /** Per-key palette overrides merged over `theme`. */
  themeColors: ThemeColors;
  model: ModelRef;
  models: ModelRef[];
  /**
   * Endpoint + resolved credential for every configured provider block,
   * including blocks that list no models yet: model discovery asks those too,
   * so `{ base_url, api_key }` alone yields a usable catalog.
   */
  providerEndpoints?: ProviderEndpoint[];
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
  /** Maximum silence allowed while consuming a streaming model response. */
  thinkingTimeoutMs?: number;
  /** Explicit thinking override; undefined asks the runner to choose per request. */
  enableThinking?: boolean;
  maxSteps: number;
  /** Approximate total context capacity of the selected model. */
  contextWindow: number;
  /** Tokens kept free for the next model response and provider overhead. */
  contextReserve: number;
  semanticCompaction: boolean;
  /** Maximum retained messages when token pressure triggers compaction. */
  maxHistoryMessages?: number;
  /** Retries for transient model transport, rate-limit, and server errors. */
  maxRetries: number;
  /** Keep AGENT/AUTO tasks alive across transient model outages (default true). */
  modelReconnect?: boolean;
  codexMode?: "native" | "cli";
  /** Maximum delay between recovery requests; default 60 seconds. */
  modelReconnectMaxDelayMs?: number;
  mcpServers: Record<string, McpServerSettings>;
  lspServers: Record<string, LspServerSettings>;
  /** Run code-intelligence queries in a disposable child process. */
  codeIntelWorker: boolean;
  backendUrl: string;
  permissionMode: "ask" | "edits" | "allow";
  /** Runtime only: interactive terminal or private Desktop, never loaded from a file/job. */
  localModelConsent?: boolean;
  /** Server-verified interactive phone job. Cannot read or store local workspace grants. */
  phoneModelConsent?: boolean;
  /** Seconds an interactive approval may wait before it is refused. 0 waits forever. */
  approvalTimeoutSeconds?: number;
  /**
   * How much planning the prompt asks for. "always" costs an extra model
   * round-trip per task (a required update_plan call), "off" never asks for a
   * plan, "auto" only asks when the work spans several steps.
   */
  planning?: "off" | "auto" | "always";
  /**
   * 极简模式: the transcript keeps the question and the final answer only.
   * Tool calls, edits, status notes and reasoning still stream past in the live
   * one-line status, so a long run stays legible without filling the screen.
   * Display only — the session, the model prompt and exports stay complete.
   */
  concise: boolean;
  /**
   * Where the terminal mouse goes. `app` (the default) takes the mouse: the
   * drag selection is painted in the palette's high-contrast fill, the wheel
   * scrolls the transcript, the scrollbar drags and links open on click.
   * `native` never switches mouse reporting on, so dragging selects with the
   * terminal's own selection and the terminal's copy shortcut (Ctrl+Shift+C,
   * right-click, select-to-copy) writes the system clipboard. `/mouse` switches
   * and persists it.
   */
  mouse: "native" | "app";
  permissions: PermissionSettings;
  mesh: MeshSettings;
  /** Optional per-TUI phone bridge, configured in config.json. */
  remote: RemoteControlSettings;
  sandbox: SandboxSettings;
  /** Optional local Kev/System One decision server; the kev_decide tool is absent when `url` is empty. */
  kev: KevSettings;
  toolOutputRetentionDays: number;
  toolOutputMaxBytes: number;
  mcpMaxTools: number;
  mcpLazy: boolean;
  /** Queryable SQLite mirror of session messages; see `session-history.ts`. */
  history: HistorySettings;
  /** Anonymous install/token statistics; see `core/usage-stats.ts`. */
  usageStats: UsageStatsSettings;
  /** Startup version check and the manual `luban update`; see `core/update.ts`. */
  updates: UpdateSettings;
  /** Skill-pack storefront; see `core/plugins.ts`. */
  plugins: PluginSettings;
}

/**
 * `plugins` block of config.json.
 *
 * The registry is a static JSON catalog of skill packs. Empty means the built-in
 * public catalog; `LUBAN_PLUGIN_REGISTRY` overrides both, which is how a test or
 * a company mirror points the same UI at its own file.
 */
export interface PluginSettings {
  /** Catalog URL; empty falls back to `DEFAULT_PLUGIN_REGISTRY`. */
  registry: string;
}

/**
 * `updates` block of config.json.
 *
 * Checking is on by default because a client that never learns about releases
 * is stuck with the bugs it already has; it is a single switch (plus a
 * per-version "don't remind me again") to stop it.
 */
export interface UpdateSettings {
  /** Ask GitHub for a newer release at startup. */
  check: boolean;
  /** A version the user asked not to be reminded about again. */
  skippedVersion: string;
}

/**
 * `usage_stats` is opt-in via the global configuration or environment only.
 * Local accounting does not require enabling uploads.
 */
export interface UsageStatsSettings {
  enabled: boolean;
  /** Collection endpoint; empty falls back to the built-in default. */
  url: string;
  /**
   * Minimum delay between two upload attempts, in hours; fractions are allowed
   * (0.25 = 15 minutes). Empty deltas are skipped, so a short interval costs
   * nothing while idle.
   */
  intervalHours: number;
}

/**
 * `history` block of config.json. The mirror is off unless `enabled` is true,
 * so an upgrade never starts writing a database nobody asked for.
 */
export interface HistorySettings {
  enabled: boolean;
  /** Database directory; empty uses `<home>/history`. */
  directory: string;
  /** Most recent messages kept per session; 0 keeps the whole transcript. */
  maxMessagesPerSession: number;
}

export interface RemoteControlSettings {
  enabled: boolean;
  host: string;
  port: number;
  relayUrl: string;
  /** Historical key `node_token_file`; contains the account's device credential. */
  nodeTokenFile: string;
  deviceTokenEnv: string;
  relayCa: string;
}

export interface PermissionSettings {
  /** Rules use `tool` or `tool:glob`, for example `bash:git *`. */
  allow: string[];
  deny: string[];
}

export interface LspServerSettings {
  command: string;
  args: string[];
  languages: string[];
  enabled: boolean;
}

export interface McpServerSettings {
  command?: string;
  url?: string;
  args: string[];
  env: Record<string, string>;
  headers: Record<string, string>;
  cwd?: string;
  enabled: boolean;
  /** Trusted servers may start at turn initialization and register native tools. */
  trusted: boolean;
}

export interface SandboxSettings {
  mode: "soft" | "strict" | "off";
  allowNetwork: boolean;
  /** File tools may request one-call approval for a real path. */
  allowOutsideWorkspace: boolean;
  /** Separate opt-in for exact-command review in soft mode. */
  askOutsideShell: boolean;
  backend: "auto" | "bwrap" | "docker" | "none";
  dockerImage: string;
  denyPatterns: string[];
}

/**
 * Kev (github.com/jaredpalmer/kev) is a local Jev-style *decision* model: it
 * answers typed noul/choice/score questions against a state instead of
 * generating prose. luban uses it as an advisor ("房谋杜断": the chat model
 * proposes, Kev decides) through the `kev_decide` tool, not as a chat backend.
 * `mode` picks the engine: the default `model` leaves the original chat model
 * in charge, `kev` turns the advisor on for consequential calls.
 */
export interface KevSettings {
  /**
   * Which engine settles a decision: `model` keeps the original behaviour and
   * lets the chat model decide unaided, `kev` registers the `kev_decide`
   * advisor tool and asks the model to consult it before consequential calls.
   */
  mode: "model" | "kev";
  /** Base URL of a running `kev.serve`; empty disables the tool. */
  url: string;
  /** Sent as `Authorization: Bearer` when the server was started with KEV_API_KEY. */
  apiKey: string;
  /** Model name in the request body; the server serves this checkpoint under any accepted name. */
  model: string;
  /** Per-request timeout in seconds. */
  timeoutSeconds: number;
}

export interface VerificationRecord {
  id: string;
  command: string;
  status: "passed" | "failed";
  output: string;
  createdAt: string;
}

export type ToolRisk = "read" | "write" | "execute" | "network";

export interface ToolDefinition {
  name: string;
  description: string;
  risk: ToolRisk;
  /** Safe to execute alongside other calls carrying the same flag. */
  parallelSafe?: boolean;
  parameters: Record<string, unknown>;
  /** Runtime-only approval metadata, never exposed as model arguments. */
  approvalReason?: string;
  approvalOnceOnly?: boolean;
  /** A terminal must not publish this prompt to attached remote clients. */
  approvalLocalOnly?: boolean;
  /** Computed by the local job, never accepted as a tool argument. */
  taskDirectory?: TaskDirectory;
  /** Only the local model address prompt offers this separate decision. */
  canRememberModel?: boolean;
  commandReview?(args: Record<string, unknown>): { kind: "restart" | "outside"; reason: string } | undefined;
  execute(args: Record<string, unknown>, signal: AbortSignal, context?: {
    confirmedRestartCommand?: string; confirmedOutsideCommand?: string; confirmedOutsidePath?: string;
    progress?: (text: string) => void;
  }): Promise<string>;
  /** Release runtime-owned resources when the session runner is closed. */
  close?(): void;
}

export type AgentEvent =
  /**
   * A line for the working indicator.
   *
   * `progress` marks a phase label that is re-announced for as long as the run
   * continues — the tool loop reports "Reviewing tool results" after *every*
   * step — as opposed to a notice about something that happened (a retry, a
   * compaction, an idle timeout, the step budget). Only notices belong in the
   * durable record: a re-announced label left one identical line per step in
   * every transcript, job log and browser timeline, which is what buried the
   * notes that carry real information.
   */
  | { type: "status"; text: string; progress?: boolean }
  /**
   * A model round trip just started. Without it a UI cannot tell "waiting for
   * the model" apart from "thinking", and a stalled request looks like work.
   */
  | { type: "model-call"; index: number }
  | { type: "input"; id: string; text: string; imageNames?: string[] }
  | { type: "delta"; text: string }
  | { type: "thinking-delta"; text: string }
  | { type: "thought"; text: string }
  | { type: "tool-start"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool-end"; id: string; name: string; ok: boolean; elapsedMs: number; preview: string; editPreview?: string }
  | { type: "usage"; input: number; output: number; cached?: number; reasoning?: number }
  | { type: "error"; text: string };

export interface RunMetrics {
  /** Request latency includes retries inside the provider adapter. */
  modelMs: number;
  /** Sum of tool execution durations; parallel work can exceed wall time. */
  toolMs: number;
  approvalMs: number;
  compactions: number;
  requests: Array<{ index: number; purpose: "task" | "compaction" | "handoff"; elapsedMs: number; firstOutputMs?: number; ok: boolean;
    /** `provider/model` that served this call, so usage can be split per model. */
    model?: string;
    usage?: { input: number; output: number; cached?: number; reasoning?: number } }>;
}

export interface RunResult {
  metrics?: RunMetrics;
  ok: boolean;
  text: string;
  steps: number;
  messages: ChatMessage[];
  /** Why execution stopped when it did not complete normally. */
  stopReason?: "max_steps" | "context" | "loop" | "truncated" | "goal_paused";
  /**
   * Model round-trips this run spent, including compaction and handoff calls.
   * Wall-clock time is dominated by these, so comparing two runtimes is mostly
   * a question of how many of them a task takes.
   */
  modelCalls: number;
  /** Milliseconds from the start of the run to its return. */
  elapsedMs: number;
}

export interface PendingInput {
  id: string;
  content: string;
  delivery: "steer" | "queue";
  createdAt: string;
  images?: AttachedImage[];
}

export interface SessionRecord {
  /** Reopen the last browser mode even when the job isn't in the recent list. */
  webMode?: WebJobMode;
  preset?: WorkspacePreset;
  /** Timing breakdown of the last completed run, preserved with the session. */
  performance?: RunMetrics;
  edits?: Array<{ id: string; name: string; preview: string }>;
  pendingInputs?: PendingInput[];
  /** Raw submitted composer inputs, including slash commands, in submission order. */
  inputHistory?: string[];
  id: string;
  title: string;
  /**
   * Where `title` came from. `"auto"` (the default, and what records written
   * before this field existed are treated as) means it is derived from the
   * opening user line and may be recomputed on every save. `"model"` means the
   * model named the session, so saving must not overwrite it with the raw
   * first line — which is exactly what used to happen.
   */
  titleSource?: "auto" | "model";
  project: string;
  workspace: string;
  mode: AgentMode;
  model: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
}
