import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { readFile } from "node:fs/promises";
import type { JobStreamRecord, MeshEvent, MeshRuntime } from "../core/mesh/runtime.js";
import type { WebJobMode } from "../core/types.js";
import { SessionStore } from "../core/session-store.js";
import { sessionPage, transcriptText, workbenchSession } from "./session-page.js";
import { liveSessions } from "../core/live-session.js";
import { processAlive } from "./daemon.js";
import { SessionHistory, sharedHistory } from "../core/session-history.js";
import type { LubanConfig, SyncMode } from "../core/types.js";
import { MAX_IMAGE_BYTES } from "../core/image-input.js";
import { InvalidImageError, withImageUploads } from "../core/vision.js";
import { loadConfig, readPersonalPermissions, refreshModelCatalogModels, saveConciseMode, savePermissionMode, savePersonalPermissions, savePreferredModel, saveProject, saveTheme, saveUpdateSettings } from "../core/config.js";
import { canReviewOutsideShell, defaultSandboxSettings, effectiveOutsidePolicy, withOutsidePolicy } from "../core/sandbox.js";
import { forgetModelAddress, rememberedModelAddress } from "../core/model-consent.js";
import { startModelCatalogRefresh } from "../core/model-catalog.js";
import { addProvider } from "../core/provider-setup.js";
import { isTransientWorkspace, visibleProjects } from "../core/project-registry.js";
import { THEMES, findTheme, resolveTheme } from "../ui/theme.js";
import { consumeCodexReset, formatCodexResetOutcome, readCodexRateLimits } from "../core/codex-account.js";
import { supportedReasoningEfforts } from "../core/model-controls.js";
import { VERSION } from "../version.js";
import { createCodexQuotaReader, codexResetRequest } from "./codex-quota.js";
import { DASHBOARD_HTML, DOCS_HTML, webAssetPath, WEB_CONTENT_TYPES } from "./assets.js";
import { ApprovalBroker, type ApprovalDecision } from "./approval.js";
import { QuestionBroker, type QuestionRequestView } from "./question.js";
import { answerSharedQuestion, publishQuestions, sharedQuestions } from "./question-bridge.js";
import { AuthGate, clearCookie, generateToken, isPairedRequest, rejectAuth, tokenCookie } from "./auth.js";
import { beginComputerAtStartup, checkPermissions, computerControl, computerSupported, unsupportedReason } from "../core/computer.js";
import { checkForUpdate, currentKind, downloadUpdate, installUpdate, type UpdateCheck } from "../core/update.js";
import {
  catalogView, DEFAULT_PLUGIN_REGISTRY, fetchCatalog, installPlugin, readInstallations, uninstallPlugin,
  type PluginCatalog,
} from "../core/plugins.js";

const MAX_BODY = 1024 * 1024;
const MAX_JOBS = 100;
const MAX_LOGS = 500;
const MAX_FILE_BYTES = 512 * 1024;
const SSE_HEARTBEAT_MS = 20_000;
const execFileAsync = promisify(execFile);

type JsonObject = Record<string, unknown>;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function record(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

/** A project id is also a folder name under the default workspaces directory. */
function cleanProjectName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name) return "";
  if (name.length > 80) throw new HttpError(400, "项目名称过长（最多 80 个字符）");
  if (name === "." || name === ".." || /[\\/\u0000-\u001f]/u.test(name)) {
    throw new HttpError(400, "项目名称不能包含路径分隔符");
  }
  if (["__proto__", "constructor", "prototype"].includes(name)) throw new HttpError(400, "项目名称不可用");
  return name;
}

function uniqueProjectName(projects: Record<string, string>, base: string, workspace: string): string {
  let name = base;
  for (let suffix = 2; projects[name] && resolve(projects[name]!) !== workspace; suffix += 1) {
    if (suffix > 99) throw new HttpError(409, "项目名称冲突，请指定一个名称");
    name = `${base}-${suffix}`;
  }
  return name;
}

function send(res: ServerResponse, status: number, type: string, body: string | Buffer): void {
  res.writeHead(status, {
    "content-type": type,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  res.end(body);
}

function json(res: ServerResponse, value: unknown, status = 200): void {
  send(res, status, "application/json; charset=utf-8", JSON.stringify(value));
}

async function readBody(req: IncomingMessage, allowImages: boolean): Promise<{ body: JsonObject; files: File[] }> {
  const type = req.headers["content-type"] ?? "";
  const multipart = allowImages && /^multipart\/form-data;/iu.test(type);
  const limit = MAX_BODY + (multipart ? MAX_IMAGE_BYTES : 0);
  const declared = Number(req.headers["content-length"] || 0);
  if (!Number.isFinite(declared) || declared < 0) throw new HttpError(400, "invalid content-length");
  if (declared > limit) throw new HttpError(413, `request body too large (${declared} bytes)`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const data = Buffer.from(chunk);
    size += data.length;
    if (size > limit) throw new HttpError(413, `request body too large (${size} bytes)`);
    chunks.push(data);
  }
  if (!size) return { body: {}, files: [] };
  const bytes = Buffer.concat(chunks);
  let payload: string;
  const files: File[] = [];
  if (multipart) {
    const form = await new Response(bytes, { headers: { "content-type": type } }).formData()
      .catch(() => { throw new HttpError(400, "无法读取图片表单"); });
    const data = form.get("payload");
    if (typeof data !== "string" || Buffer.byteLength(data) > MAX_BODY) throw new HttpError(400, "invalid payload");
    payload = data;
    for (const file of form.getAll("images")) {
      if (typeof file === "string") throw new HttpError(400, "请选择图片文件");
      files.push(file);
    }
  } else payload = bytes.toString("utf8");
  try { return { body: record(JSON.parse(payload)), files }; }
  catch { throw new HttpError(400, "invalid JSON body"); }
}

/** Resolve a client-supplied path inside the workspace, rejecting traversal and symlink escapes. */
async function resolveInsideRoot(root: string, sub: string): Promise<{ root: string; target: string; rel: string }> {
  const canonicalRoot = await realpath(root);
  const target = resolve(canonicalRoot, sub || ".");
  const rel = relative(canonicalRoot, target);
  if (rel === ".." || rel.startsWith(`..${sep}`)) throw new HttpError(400, `path escapes workspace: ${sub}`);
  const canonicalTarget = await realpath(target);
  const canonicalRel = relative(canonicalRoot, canonicalTarget);
  if (canonicalRel === ".." || canonicalRel.startsWith(`..${sep}`)) throw new HttpError(400, `symlink escapes workspace: ${sub}`);
  return { root: canonicalRoot, target: canonicalTarget, rel: canonicalRel.split(sep).join("/") };
}

async function workspaceTree(root: string, sub: string): Promise<JsonObject[]> {
  const { root: canonicalRoot, target } = await resolveInsideRoot(root, sub);
  const entries = await readdir(target, { withFileTypes: true });
  const rows: JsonObject[] = [];
  for (const entry of entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))) {
    if (entry.name === ".git" || entry.isSymbolicLink()) continue;
    const path = resolve(target, entry.name);
    const itemPath = relative(canonicalRoot, path).split(sep).join("/");
    if (entry.isDirectory()) rows.push({ name: entry.name, path: itemPath, type: "dir", children: [] });
    else if (entry.isFile()) rows.push({ name: entry.name, path: itemPath, type: "file", size: (await lstat(path)).size });
  }
  return rows;
}

const BINARY_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz", ".tar", ".7z", ".woff", ".woff2", ".ttf", ".otf", ".mp3", ".mp4", ".wasm", ".so", ".dylib", ".dll", ".exe", ".bin", ".node"]);

/**
 * Types the asset route hands back. Images only: the endpoint exists so a
 * Markdown preview can show `![](./shot.png)` from the workspace, not so the
 * web UI grows a general file server — `/api/file` already returns text as
 * JSON, and echoing arbitrary bytes back same-origin is how an opened document
 * turns into script execution.
 */
const ASSET_CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".jfif": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp",
  ".ico": "image/x-icon", ".svg": "image/svg+xml",
};

/** A screenshot a preview references is small; never stream an arbitrary blob. */
const MAX_ASSET_BYTES = 32 * 1024 * 1024;

async function readWorkspaceAsset(root: string, path: string): Promise<{ body: Buffer; type: string; rel: string }> {
  let resolved: { target: string; rel: string };
  try {
    resolved = await resolveInsideRoot(root, path);
  } catch (error) {
    // A missing image is the common case (a README pointing at a deleted
    // screenshot); report 404 so the client can hide the frame instead of
    // showing a server error.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, `找不到图片：${path}`);
    throw error;
  }
  const info = await stat(resolved.target).catch(() => undefined);
  if (!info?.isFile()) throw new HttpError(404, `找不到图片：${path}`);
  const type = ASSET_CONTENT_TYPES[extname(resolved.target).toLowerCase()];
  if (!type) throw new HttpError(415, `不是可显示的图片：${resolved.rel}`);
  if (info.size > MAX_ASSET_BYTES) throw new HttpError(413, `图片过大（${info.size} 字节）：${resolved.rel}`);
  return { body: await readFile(resolved.target), type, rel: resolved.rel };
}

async function readWorkspaceFile(root: string, path: string): Promise<JsonObject> {
  const { target, rel } = await resolveInsideRoot(root, path);
  const info = await stat(target);
  if (!info.isFile()) throw new HttpError(400, "not a regular file");
  const extension = extname(target).toLowerCase();
  if (BINARY_EXTENSIONS.has(extension)) {
    return { path: rel, size: info.size, binary: true, truncated: false, content: "", language: extension.replace(/^\./u, "") };
  }
  const raw = await readFile(target);
  const truncated = raw.length > MAX_FILE_BYTES;
  const sliced = truncated ? raw.subarray(0, MAX_FILE_BYTES) : raw;
  if (sliced.includes(0)) {
    return { path: rel, size: info.size, binary: true, truncated, content: "", language: extension.replace(/^\./u, "") };
  }
  const content = sliced.toString("utf8");
  return {
    path: rel, size: info.size, binary: false, truncated, content,
    language: extension.replace(/^\./u, "") || "text",
    lines: content ? content.replace(/\n$/u, "").split("\n").length : 0,
  };
}

async function workspaceDiff(root: string): Promise<JsonObject> {
  try {
    const [{ stdout: patch }, { stdout: names }] = await Promise.all([
      execFileAsync("git", ["-C", root, "--no-pager", "diff", "--no-ext-diff", "--unified=80", "HEAD", "--", "."], { maxBuffer: 4 * 1024 * 1024 }),
      execFileAsync("git", ["-C", root, "diff", "--name-status", "HEAD", "--", "."], { maxBuffer: 512 * 1024 }),
    ]);
    return { available: true, files: names.trim().split("\n").filter(Boolean).map(line => { const [status, ...path] = line.split("\t"); return { status, path: path.join("\t") }; }), patch };
  } catch (error) {
    return { available: false, files: [], patch: "", error: error instanceof Error ? error.message : String(error) };
  }
}

async function fileVersions(root: string, path: string): Promise<JsonObject> {
  const { rel, target } = await resolveInsideRoot(root, path);
  if (!rel) throw new HttpError(400, "file path escapes workspace");
  const current = await readFile(target, "utf8");
  let original = "";
  try { ({ stdout: original } = await execFileAsync("git", ["-C", root, "show", `HEAD:${rel}`], { maxBuffer: 2 * 1024 * 1024 })); } catch { /* untracked file */ }
  return { path: rel, original, current };
}

function diffPage(data: JsonObject): string {
  const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const patch = escape(String(data.patch || "")).split("\n").map(line => {
    const cls = line.startsWith("+") && !line.startsWith("+++") ? "add" : line.startsWith("-") && !line.startsWith("---") ? "del" : "";
    return `<span class="${cls}">${line || " "}</span>`;
  }).join("\n");
  const files = (Array.isArray(data.files) ? data.files : []).map(file => {
    const item = record(file); return `<li><b>${escape(String(item.status || "M"))}</b> ${escape(String(item.path || ""))}</li>`;
  }).join("");
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>代码变更 · luban</title><style>body{margin:0;background:#080a0d;color:#e8ecf2;font:14px/1.5 system-ui;padding:24px}main{max-width:1100px;margin:auto}h1{font-size:20px}.files,pre{background:#12161e;border:1px solid #28303d;border-radius:8px}.files{padding:12px 28px}.files li{padding:3px;font:12px monospace}pre{padding:14px;overflow:auto;font:12px/1.5 monospace}.add{color:#8ee6b8}.del{color:#ff9aa8}.muted{color:#8993a3}</style><main><p><a href="/" style="color:#72a7ff">← 返回控制台</a></p><h1>代码变更</h1><p class="muted">工作区修改相对于当前 Git HEAD 的对比</p><ul class="files">${files || "<li class=muted>没有检测到 Git 变更</li>"}</ul><pre>${patch || "没有可显示的差异"}</pre></main>`;
}

export interface LubanWebServerOptions {
  host?: string;
  port?: number;
  /** Dedicated, non-relayed backend launched by the desktop window. */
  desktop?: boolean;
  /** Authenticated phone backend. Only loopback can also read other processes. */
  phone?: boolean;
  /** Local GUI only: answer jobs in this workspace, without Desktop grants. */
  workspaceQuestions?: boolean;
  /** Publishing does not grant read access. Shared listeners only publish to the computer. */
  publishQuestions?: boolean | "computer";
  /** Installed by the CLI so browser clients can answer tool approval prompts. */
  approvals?: ApprovalBroker;
  questions?: QuestionBroker;
  /**
   * Access token for browser clients. Required as soon as the server listens
   * beyond loopback, because every route can start an agent that runs shell
   * commands in the workspace.
   */
  token?: string;
}

export class LubanWebServer {
  private server?: Server;
  private readonly codexQuota = createCodexQuotaReader();
  private codexResetting = false;
  private readonly listeners = new Set<ServerResponse>();
  private readonly sessionReader: SessionStore;
  // Never rebuild provenance from job files, sessions, or client-supplied flags.
  private readonly submissions = new Map<string, {
    mode: WebJobMode; interactive: boolean; phoneWorkspace?: string; phoneCommandGrantId?: string;
  }>();
  /** Only the paired tunnel gets this in-memory credential, never the GUI or daemon state. */
  readonly pairedPhoneToken?: string;
  private readonly desktop: boolean;
  private readonly questionScope?: "home" | "workspace";
  private readonly questionAudience?: "all" | "computer";
  private stopSharingQuestions?: () => void;
  private heartbeat?: NodeJS.Timeout;
  private detach?: () => void;
  /** One release check per (version, kind, server) per 10 minutes, shared by every browser tab. */
  private updateCache?: { key: string; at: number; value: UpdateCheck };
  private updateInstalling = false;
  /** The plugin catalog is a static file; five minutes is plenty and keeps GitHub raw quiet. */
  private pluginCache?: { url: string; at: number; catalog: PluginCatalog };
  host: string;
  port: number;
  readonly approvals?: ApprovalBroker;
  readonly questions?: QuestionBroker;
  readonly auth?: AuthGate;

  constructor(readonly config: LubanConfig, readonly mesh: MeshRuntime, options: LubanWebServerOptions = {}) {
    this.sessionReader = new SessionStore(config.home);
    this.host = options.host || "127.0.0.1";
    this.port = options.port ?? 0;
    if (options.approvals) this.approvals = options.approvals;
    if (options.questions) this.questions = options.questions;
    if (options.token?.trim()) this.auth = new AuthGate(options.token);
    this.desktop = Boolean(options.desktop && !options.phone && this.requiresToken && this.approvals && this.host === "127.0.0.1" && !config.mesh.enabled);
    const loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(this.host);
    const computerOnly = !loopback || options.publishQuestions === "computer";
    // A wildcard listener accepts the local tunnel too. Authenticate each
    // connection in route(), without granting the LAN access to other processes.
    if (options.phone && !options.desktop && this.requiresToken && this.approvals
      && (loopback || this.host === "0.0.0.0" || this.host === "::")) this.pairedPhoneToken = generateToken();
    if (!computerOnly && this.requiresToken && this.questions) {
      if (options.phone) this.questionScope = "home";
      else if (this.desktop || options.workspaceQuestions) this.questionScope = "workspace";
    }
    if (this.questionScope || options.publishQuestions || (options.phone && this.requiresToken)) {
      this.questionAudience = computerOnly ? "computer" : "all";
    }
    if (!this.auth && !loopback) {
      throw new Error("非本机 Web 监听需要 --token 或 LUBAN_WEB_TOKEN");
    }
  }

  /** True when a token was configured, i.e. requests must carry one. */
  get requiresToken(): boolean {
    return Boolean(this.auth?.enabled);
  }

  /** True when the client asked for interactive approval on this job. */
  isInteractiveJob(id: string): boolean {
    return this.submissions.get(id)?.interactive === true;
  }

  jobMode(id: string): WebJobMode {
    return this.submissions.get(id)?.mode ?? "agent";
  }

  isDesktopJob(id: string, workspace: string): boolean {
    return this.desktop && this.isInteractiveJob(id) && resolve(workspace) === resolve(this.config.workspace);
  }

  isPhoneJob(id: string, workspace: string): boolean {
    return this.isInteractiveJob(id) && this.submissions.get(id)?.phoneWorkspace === resolve(workspace);
  }

  personalPermissions(id: string, workspace: string) {
    if (this.jobMode(id) !== "personal") return undefined;
    const desktop = this.isDesktopJob(id, workspace);
    if (!desktop && !this.isPhoneJob(id, workspace)) return undefined;
    // Require consent at submission AND execution. A queued job cannot acquire
    // more shell access when the owner enables the switch later.
    const saved = readPersonalPermissions(this.config.home);
    if (!desktop && !saved.shareWithPhone) return undefined;
    return { permissionMode: saved.permissionMode, permissions: saved.permissions,
      phoneAllowAllCommands: !desktop && saved.phoneCommandGrantId !== undefined
        && this.submissions.get(id)?.phoneCommandGrantId === saved.phoneCommandGrantId };
  }

  async start(): Promise<string> {
    if (this.server) return this.url();
    // Ask every configured provider which models it serves now, so a model
    // released after this build is already in the picker. Background only: the
    // cache makes the first screen instant and a slow provider changes nothing.
    startModelCatalogRefresh({ ...this.config, localModelConsent: this.desktop, phoneModelConsent: false });
    await beginComputerAtStartup(this.config.home, this.config.workspace, this.config.computerEnabled ?? false);
    this.server = createServer((req, res) => { void this.route(req, res); });
    this.server.requestTimeout = 130_000;
    this.server.headersTimeout = 15_000;
    this.detach = this.mesh.onEvent(event => this.broadcast(event));
    await new Promise<void>((resolveStart, reject) => {
      const onError = (error: Error) => reject(new Error(`web ${this.host}:${this.port}: ${error.message}`));
      this.server!.once("error", onError);
      this.server!.listen(this.port, this.host, () => {
        this.server!.removeListener("error", onError);
        const address = this.server!.address();
        if (address && typeof address !== "string") this.port = address.port;
        resolveStart();
      });
    });
    const audience = this.questionAudience;
    if (audience && this.questions) {
      // Keep same-workspace computer answers, but never relay a privileged
      // question to another phone backend with a regular Web token.
      this.stopSharingQuestions = publishQuestions(this.config.home, this.questions,
        id => this.mesh.requiresPairedInput(id) ? "computer" : audience);
    }
    this.heartbeat = setInterval(() => this.write(this.listeners, ": keep-alive\n\n"), SSE_HEARTBEAT_MS);
    this.heartbeat.unref?.();
    return this.url();
  }

  url(): string {
    const displayHost = ["0.0.0.0", "::", "::0"].includes(this.host) ? "127.0.0.1" : this.host;
    return `http://${displayHost.includes(":") ? `[${displayHost}]` : displayHost}:${this.port}/`;
  }

  async stop(): Promise<void> {
    await computerControl({ home: this.config.home, workspace: this.config.workspace }).clearActivity();
    const server = this.server;
    this.server = undefined;
    this.detach?.();
    this.detach = undefined;
    this.stopSharingQuestions?.();
    this.stopSharingQuestions = undefined;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    for (const listener of this.listeners) listener.end();
    this.listeners.clear();
    this.submissions.clear();
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolveStop) => server.close(() => resolveStop())).catch(() => undefined);
  }

  private write(listeners: Iterable<ServerResponse>, body: string): void {
    for (const listener of listeners) {
      try { listener.write(body); } catch { this.listeners.delete(listener); }
    }
  }

  private broadcast(event: MeshEvent): void {
    if (!this.listeners.size) return;
    if (event.type === "job-log" || event.type === "job-event") {
      // Only the job detail view needs per-line traffic; keep it scoped so a
      // busy node does not push megabytes to every open tab.
      this.write(this.listeners, `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      return;
    }
    if (event.type === "peer" || event.type === "chat" || event.type === "job") {
      this.write(this.listeners, `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url || "/", "http://luban.local");
      // A daemon also serves ordinary Web clients. Only the tunnel injects the
      // separate header credential after authenticating a paired request.
      const paired = isPairedRequest(req, this.pairedPhoneToken);
      const decision = this.auth ? this.auth.check(req, url, paired && this.pairedPhoneToken ? [this.pairedPhoneToken] : []) : { ok: true as const };
      if (!decision.ok) return rejectAuth(res, decision, url.pathname.startsWith("/api/"));
      // One link carrying ?token= is exchanged for a cookie, so the SSE stream
      // (EventSource cannot send headers) authenticates on every reconnect.
      if (decision.source === "query" && decision.token) res.setHeader("set-cookie", tokenCookie(decision.token));
      if (url.pathname === "/login" || url.pathname === "/login/") {
        res.writeHead(302, { location: "/m/" });
        res.end();
        return;
      }
      if (url.pathname === "/logout") {
        res.writeHead(302, { location: "/m/", "set-cookie": clearCookie("luban_token") });
        res.end();
        return;
      }
      if (req.method === "GET") return await this.get(url, res, paired);
      if (req.method === "POST") return await this.post(url, req, res, paired);
      if (req.method === "OPTIONS") {
        res.writeHead(204, { allow: "GET, POST, OPTIONS" });
        res.end();
        return;
      }
      throw new HttpError(405, "method not allowed");
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = error instanceof HttpError ? error.status : error instanceof InvalidImageError ? 400 : 500;
      json(res, { ok: false, error: error instanceof Error ? error.message : String(error) }, status);
    }
  }

  /** Fetch the catalog, memoised per registry URL unless `refresh` is asked for. */
  private async pluginCatalog(refresh = false): Promise<PluginCatalog> {
    const url = this.config.plugins?.registry || DEFAULT_PLUGIN_REGISTRY;
    const cached = this.pluginCache;
    if (!refresh && cached && cached.url === url && Date.now() - cached.at < 5 * 60_000) return cached.catalog;
    const catalog = await fetchCatalog(url);
    this.pluginCache = { url, at: Date.now(), catalog };
    return catalog;
  }

  private visiblePrompts<T extends { job_id: string }>(prompts: T[], paired: boolean): T[] {
    return paired ? prompts : prompts.filter(item => !this.mesh.requiresPairedInput(item.job_id));
  }

  // Check the broker's owner, never a job id supplied by the caller.
  private checkPromptAccess(prompts: { id: string; job_id: string }[], id: string): void {
    const prompt = prompts.find(item => item.id === id);
    if (prompt && this.mesh.requiresPairedInput(prompt.job_id)) {
      throw new HttpError(403, "请在配对手机上处理此任务");
    }
  }

  private async pendingQuestions(jobId?: string): Promise<QuestionRequestView[]> {
    if (!this.questionScope || !this.questions) return this.questions?.pending(jobId) ?? [];
    const local = this.questions.pending();
    const all = await sharedQuestions(this.config.home, local, this.questionScope === "workspace" ? this.config.workspace : undefined);
    if (this.questionScope === "workspace") {
      // The daemon may register `demo-2` while Desktop calls the directory
      // `demo`. Only tag jobs checked by real path, never relabel their history.
      for (const q of all) {
        if (q.project_id && q.project_id !== this.config.project) q.workspace_project = this.config.project;
      }
      // Own jobs without a live session have not passed the directory check.
      for (const item of local) if (!all.some(q => q.id === item.id)) all.push(item);
    }
    return jobId ? all.filter(item => item.job_id === jobId) : all;
  }

  // The terminal has no job file. A question proves activity, not ownership of input.
  private async sessionQuestions(project: string, id: string): Promise<QuestionRequestView[]> {
    if (!this.questionScope) return [];
    return (await this.pendingQuestions()).filter(q => q.project_id === project && q.session_id === id);
  }

  private async sessionBusy(project: string, id: string): Promise<boolean> {
    return (await this.sessionQuestions(project, id)).length > 0 || Boolean(liveSessions.status(this.config.home, project, id)?.running);
  }

  private async get(url: URL, res: ServerResponse, paired: boolean): Promise<void> {
    if (url.pathname === "/api/events") return this.eventStream(res);
    if (["/", "/index.html"].includes(url.pathname)) {
      const bundle = await readFile(webAssetPath("index.html"), "utf8").catch(() => undefined);
      if (bundle) return send(res, 200, "text/html; charset=utf-8", bundle);
      const dashboard = DASHBOARD_HTML.replace('<a href="/docs/"', '<a href="/diff" style="margin-left:auto;color:inherit">代码变更</a><a href="/docs/"');
      return send(res, 200, "text/html; charset=utf-8", dashboard);
    }
    if (url.pathname.startsWith("/assets/") || url.pathname === "/icon-192.png") return this.webAsset(url.pathname, res);
    // Phone console. Served under /m/ so its relative asset URLs resolve, and so
    // the desktop page and the mobile page can be bookmarked independently.
    if (url.pathname === "/m") {
      res.writeHead(302, { location: "/m/" });
      res.end();
      return;
    }
    if (url.pathname === "/m/" || url.pathname === "/m/index.html") {
      const mobile = await readFile(webAssetPath("mobile.html"), "utf8").catch(() => undefined);
      if (!mobile) throw new HttpError(404, "mobile console bundle missing; run npm run build:web");
      // A relay outage or two 404s must not downgrade a phone to plaintext.
      return send(res, 200, "text/html; charset=utf-8", mobile.replace(/<html\b/iu, "<html data-luban-direct"));
    }
    if (url.pathname.startsWith("/m/")) return this.webAsset(url.pathname.slice(2), res);
    if (url.pathname === "/diff") {
      const project = url.searchParams.get("project") || this.config.project;
      return send(res, 200, "text/html; charset=utf-8", diffPage({ project, ...(await workspaceDiff(await this.mesh.workspaceFor(project))) }));
    }
    if (["/docs", "/docs/", "/docs/index.html"].includes(url.pathname)) return send(res, 200, "text/html; charset=utf-8", DOCS_HTML);
    if (url.pathname === "/api/docs") return json(res, [{ name: "index.html", title: "luban Web API", size: Buffer.byteLength(DOCS_HTML) }]);
    if (url.pathname === "/healthz") return json(res, { ok: true, serving: this.mesh.isServing() });
    if (url.pathname === "/favicon.ico") return send(res, 204, "image/x-icon", "");
    if (url.pathname === "/api/node") {
      // The Codex CLI can refresh its model cache while this server runs; pick
      // the new models up here instead of requiring a restart. The selected
      // model keeps its identity, only its label may change.
      const models = refreshModelCatalogModels(this.config);
      if (models !== this.config.models) {
        this.config.models = models;
        this.config.model = models.find(model => model.id === this.config.model.id) ?? this.config.model;
      }
      const personal = this.desktop || paired ? readPersonalPermissions(this.config.home, this.config.sandbox) : undefined;
      return json(res, {
        name: this.config.mesh.nodeName,
        personal_permission: personal && (paired ? personal.shareWithPhone : personal.permissionMode !== "ask" || personal.permissions.allow.length)
          ? personal.permissionMode : undefined,
        phone_allow_all_commands: paired ? personal?.phoneAllowAllCommands : undefined,
        desktop_permissions: this.desktop && personal ? {
          mode: personal.permissionMode, unreviewed: personal.unreviewedMode, allow_all_commands: personal.allowAllCommands,
          mode_reviewed: personal.modeReviewed, share_with_phone: personal.shareWithPhone, trust_codex: personal.trustCodex,
          phone_allow_all_commands: personal.phoneAllowAllCommands,
          outside: effectiveOutsidePolicy(personal.sandbox), legacy_outside: personal.legacyOutside,
          shell_review: canReviewOutsideShell(withOutsidePolicy(personal.sandbox, "shell")),
          sandbox_off: personal.sandbox.mode === "off",
          remembered_model: rememberedModelAddress(this.config, this.config.model),
        } : undefined,
        workspace: this.config.workspace,
        project: this.config.project,
        host: this.config.mesh.host,
        port: this.config.mesh.port,
        udp_port: this.config.mesh.udpPort,
        capabilities: this.config.mesh.capabilities,
        // Only spaces a phone can actually open: a dozen `luban-term-*` probe
        // leftovers read as "my workspaces are a mess", and a directory that is
        // gone (another machine's config, a deleted clone) cannot be opened.
        projects: visibleProjects(this.mesh.projectMap(), {
          keep: this.config.project, workspace: this.config.workspace,
          allowTransient: process.env.LUBAN_ALLOW_TEMP_WORKSPACES === "1",
        }),
        serving: this.mesh.isServing(),
        model: this.config.model.model,
        model_id: this.config.model.id,
        provider: this.config.model.provider,
        reasoning_effort: this.config.model.reasoningEffort ?? null,
        models: this.config.models.map(model => ({ id: model.id, name: model.name, provider: model.provider,
          vision: model.capabilities?.vision === true,
          reasoning_effort: model.reasoningEffort ?? null, reasoning_efforts: supportedReasoningEfforts(model) })),
        // 极简模式 is a display preference, but the browser cannot read
        // config.json, so the node reports it next to the model and version.
        concise: this.config.concise === true,
        version: VERSION,
        runtime: "nodejs",
        interactive: Boolean(this.approvals),
        auth_required: this.requiresToken,
        web: { host: this.host, port: this.port },
      });
    }
    if (url.pathname === "/api/codex/quota") {
      if (this.config.model.provider !== "codex") throw new HttpError(409, "当前模型不是 Codex");
      return json(res, await this.codexQuota.read());
    }
    if (url.pathname === "/api/themes") {
      return json(res, { active: resolveTheme(this.config.theme || "midnight", this.config.themeColors),
        themes: THEMES.map(({ id, label, mode, description }) => ({ id, label, mode, description })) });
    }
    /**
     * "Is there a newer luban?" for the browser workbench.
     *
     * Cached for ten minutes because the sidebar asks on every mount and a
     * release check is not worth one request per tab. `?refresh=1` is the
     * explicit "check now" button, and the switch is reported even when it is
     * off so the settings UI can show its own state instead of guessing.
     */
    if (url.pathname === "/api/update") {
      const settings = this.config.updates;
      const base = {
        settings: { check: settings.check, skippedVersion: settings.skippedVersion },
        installing: this.updateInstalling,
        // The panel phrases the 升级 button per platform; only macOS swaps the
        // bundle and reopens it, Linux hands a .deb to the package manager.
        platform: process.platform,
      };
      // `LUBAN_NO_UPDATE_CHECK=1` is the machine-wide off switch (CI, air-gapped);
      // the user's own switch is reported above so the settings row can show it.
      if (!settings.check || process.env.LUBAN_NO_UPDATE_CHECK === "1") {
        return json(res, { ...base, check: { status: "disabled", current: VERSION } });
      }
      const key = `${VERSION}|${currentKind()}|${settings.skippedVersion}`;
      const fresh = this.updateCache && this.updateCache.key === key && Date.now() - this.updateCache.at < 10 * 60_000;
      if (fresh && url.searchParams.get("refresh") !== "1") return json(res, { ...base, check: this.updateCache!.value });
      const check = await checkForUpdate({
        currentVersion: VERSION,
        kind: currentKind(),
        skippedVersion: settings.skippedVersion,
      });
      this.updateCache = { key, at: Date.now(), value: check };
      return json(res, { ...base, check });
    }
    /**
     * Skill-pack storefront. Filtering happens here so typing in the search box
     * costs no extra request; installed state rides along so one payload draws
     * the whole list.
     */
    if (url.pathname === "/api/plugins") {
      const registry = this.config.plugins?.registry || DEFAULT_PLUGIN_REGISTRY;
      const installations = await readInstallations(this.config.home);
      try {
        const catalog = await this.pluginCatalog(url.searchParams.get("refresh") === "1");
        return json(res, {
          ok: true, registry, updatedAt: catalog.updatedAt,
          plugins: catalogView(catalog, installations, (url.searchParams.get("q") ?? "").trim()),
          installed: Object.values(installations),
        });
      } catch (error) {
        // Being offline is not a broken storefront: the installed list still
        // works and the message says which URL did not answer.
        return json(res, {
          ok: true, registry, plugins: [], installed: Object.values(installations),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (url.pathname === "/api/peers") {
      return json(res, this.mesh.peers().map((peer) => ({
        name: peer.name,
        host: peer.host,
        port: peer.port,
        udp_port: peer.udpPort,
        capabilities: peer.capabilities,
        version: peer.version || "unknown",
        last_seen: peer.lastSeen,
        note: peer.note,
        online: peer.online,
      })));
    }
    if (url.pathname === "/api/inbox") return json(res, await this.mesh.inbox(Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 50)))));
    if (url.pathname === "/api/computer") {
      // The switch's own status line: is a session open, and can the OS actually
      // take synthetic input right now (macOS permissions change under us).
      const control = computerControl({ home: this.config.home, workspace: this.config.workspace });
      const status: Record<string, unknown> = { enabled: control.enabled, platform: process.platform, supported: computerSupported() };
      try {
        const permissions = await checkPermissions(this.config.home);
        status.accessibility = permissions.accessible;
        status.postEvent = permissions.postEvent;
        status.screenRecording = permissions.screenRecording;
        status.displayScale = permissions.displayScale;
      } catch (error) {
        status.error = error instanceof Error ? error.message : String(error);
      }
      return json(res, status);
    }
    if (url.pathname === "/api/jobs") {
      // The job folder is one per machine, so a console that names no project
      // still sees every workspace (the desktop console wants that). The phone
      // names the workspace it is showing: without it a session of another
      // project read like a turn of the conversation on screen.
      const jobs = await this.mesh.jobs(MAX_JOBS, url.searchParams.get("project") || undefined, { omitLogs: true });
      if (url.searchParams.get("summary") === "1") {
        // Registrations on a computer share the job files but not the agent inbox.
        return json(res, jobs.map(({ id, title, instruction, project_id, session_id, status, progress, created_at, updated_at, resume_count }) =>
          ({ id, title: title || instruction?.slice(0, 80), project_id, session_id, status, progress, created_at, updated_at, resume_count,
            accepts_input: status === "working" && this.mesh.acceptsInput(id, paired) })));
      }
      // The console polls this list every couple of seconds for its run rows and
      // reads nothing but the summary: a run's logs arrive with /api/jobs/:id and
      // its events with the stream. Shipping up to 500 log lines per run made the
      // reply ~2MB, and every poll paid to parse a transcript the window already
      // had — which grew the renderer by about a megabyte a second.
      return json(res, jobs);
    }
    const streamMatch = /^\/api\/jobs\/([^/]+)\/stream$/u.exec(url.pathname);
    if (streamMatch) {
      const id = decodeURIComponent(streamMatch[1]!);
      if (!await this.mesh.store.get(id)) throw new HttpError(404, "unknown job");
      const since = Math.max(0, Number(url.searchParams.get("since") || 0) || 0);
      const stream = this.mesh.jobStream(id, since);
      return json(res, { ok: true, job_id: id, next: stream.next, complete: stream.complete, events: stream.events });
    }
    const jobMatch = /^\/api\/jobs\/([^/]+)$/u.exec(url.pathname);
    if (jobMatch) {
      const id = decodeURIComponent(jobMatch[1]!);
      const job = await this.mesh.store.get(id);
      if (!job) throw new HttpError(404, "unknown job");
      // `since` lets the poll that watches a running job ask only for the frames
      // it has not seen: replaying the whole stream every 2.5s cost more renderer
      // memory than the run itself.
      const since = Math.max(0, Number(url.searchParams.get("since") || 0) || 0);
      const stream = this.mesh.jobStream(id, since);
      return json(res, {
        ...job,
        // Phone clients render events; never resend a large log tail on each poll.
        logs: url.searchParams.get("mobile") === "1" ? [] : (job.logs || []).slice(-MAX_LOGS),
        events: stream.events,
        event_next: stream.next,
        event_complete: stream.complete,
        accepts_input: job.status === "working" && this.mesh.acceptsInput(id, paired),
        interactive: this.isInteractiveJob(id),
        approvals: this.visiblePrompts(this.approvals?.pending(id) ?? [], paired),
        questions: this.visiblePrompts(await this.pendingQuestions(id), paired),
      });
    }
    if (url.pathname === "/api/approvals") {
      if (!this.approvals) return json(res, []);
      const job = url.searchParams.get("job") || undefined;
      return json(res, this.visiblePrompts(this.approvals.pending(job), paired));
    }
    if (url.pathname === "/api/questions") {
      return json(res, this.visiblePrompts(await this.pendingQuestions(url.searchParams.get("job") || undefined), paired));
    }
    if (url.pathname === "/api/workspace") {
      const project = url.searchParams.get("project") || this.config.project;
      const root = await this.mesh.workspaceFor(project);
      return json(res, { project, root, tree: await workspaceTree(root, url.searchParams.get("sub") || "") });
    }
    if (url.pathname === "/api/file") {
      const project = url.searchParams.get("project") || this.config.project;
      return json(res, await readWorkspaceFile(await this.mesh.workspaceFor(project), url.searchParams.get("path") || ""));
    }
    // Markdown previews render workspace images through here. The response is
    // bytes with a fixed image type, so the preview never needs the file as base64.
    if (url.pathname === "/api/asset") {
      const project = url.searchParams.get("project") || this.config.project;
      const asset = await readWorkspaceAsset(await this.mesh.workspaceFor(project), url.searchParams.get("path") || "");
      return send(res, 200, asset.type, asset.body);
    }
    if (url.pathname === "/api/file-versions") {
      const project = url.searchParams.get("project") || this.config.project;
      return json(res, await fileVersions(await this.mesh.workspaceFor(project), url.searchParams.get("path") || ""));
    }
    if (url.pathname === "/api/diff") {
      const project = url.searchParams.get("project") || this.config.project;
      return json(res, { project, ...(await workspaceDiff(await this.mesh.workspaceFor(project))) });
    }
    if (url.pathname === "/api/automations") {
      const project = url.searchParams.get("project") || this.config.project;
      const workspace = this.mesh.projectMap()[project];
      if (!workspace) throw new HttpError(404, "unknown project");
      const { BotQueue } = await import("../core/bot.js");
      const tasks = await new BotQueue(this.config.home).list();
      return json(res, tasks.filter(({ task }) => resolve(task.workspace) === resolve(workspace))
        .map(({ task, state }) => ({ id: task.id, prompt: task.prompt, status: state.status, at: state.nextAt || task.at, every: task.every })));
    }
    if (url.pathname === "/api/sessions") {
      // The phone polls one compact snapshot per registration, not a page of
      // history per project. Local turns include terminal and job-backed runs.
      if (url.searchParams.get("view") === "running") {
        const running = new Map<string, { project: string; id: string; shared?: boolean }>();
        for (const { project, id } of liveSessions.runningSummary(this.config.home)) {
          running.set(`${project}\0${id}`, { project, id });
        }
        if (this.questionScope) for (const { project_id: project, session_id: id } of await this.pendingQuestions()) {
          if (project && id && !running.has(`${project}\0${id}`)) running.set(`${project}\0${id}`, { project, id, shared: true });
        }
        // Desktop windows use a loopback backend. The daemon sees their jobs
        // on disk but doesn't own their live event stream or input queue.
        const jobs = await this.mesh.jobs(MAX_JOBS, undefined, { omitLogs: true });
        for (const job of jobs) {
          const { project_id: project, session_id: id } = job;
          if (job.status !== "working" || !project || !id || job.instance_id === this.mesh.instance
            || !job.owner_pid || !processAlive(job.owner_pid)) continue;
          const key = `${project}\0${id}`;
          if (!running.has(key)) running.set(key, { project, id, shared: true });
        }
        return json(res, { running: [...running.values()] });
      }
      const project = url.searchParams.get("project") || this.config.project;
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 60)));
      const includeEmpty = url.searchParams.get("includeEmpty") === "1";
      const overlay = new Map((await this.sessionReader.listSummaries(project)).map(row => [row.id, { ...row, running: false }]));
      for (const live of liveSessions.summaries(this.config.home, project)) {
        const saved = overlay.get(live.id);
        // A model title is saved after finish without changing the transcript's
        // updatedAt. An idle snapshot must not mask that title on a tie.
        if (live.running || !saved || live.updatedAt > saved.updatedAt) overlay.set(live.id, live);
      }
      if (this.questionScope) for (const question of await this.pendingQuestions()) {
        const row = question.project_id === project && question.session_id && overlay.get(question.session_id);
        if (row) row.running = true;
      }
      const sessions = [...overlay.values()].filter(row => includeEmpty || row.running || row.messages > 0)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id)).slice(0, limit);
      return json(res, sessions);
    }
    if (url.pathname === "/api/history") {
      const query = url.searchParams.get("q");
      const project = url.searchParams.get("project") || undefined;
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 30)));
      const history = SessionHistory.openForRead(this.config.history, this.config.home);
      if (!history) return json(res, { enabled: this.config.history.enabled, sessions: [], hits: [] });
      try {
        return json(res, query
          ? { enabled: true, hits: history.search(query, limit) }
          : { enabled: true, sessions: history.sessions(project, limit) });
      } finally {
        history.close();
      }
    }
    const sessionMatch = /^\/api\/sessions\/([^/]+)$/u.exec(url.pathname);
    if (sessionMatch) {
      const project = url.searchParams.get("project") || this.config.project;
      const id = decodeURIComponent(sessionMatch[1]!);
      const paged = url.searchParams.has("limit") || url.searchParams.has("before");
      const workbench = url.searchParams.get("view") === "workbench";
      const saved = paged || workbench ? await this.sessionReader.snapshot(id, project) : await this.sessionReader.load(id, project);
      const live = liveSessions.get(this.config.home, project, id);
      const session = live && (live.running || !saved || live.session.updatedAt > saved.updatedAt) ? live.session : saved;
      if (!session) throw new HttpError(404, "unknown session");
      // A phone reopening a conversation needs the exact owner for /api/input.
      // Terminal runs have no job, and finished snapshots retain an old jobId.
      const tail = !url.searchParams.has("before");
      const pending = live?.running ? [] : await this.sessionQuestions(project, id);
      const remoteJob = pending.find(q => q.job_id !== id)?.job_id;
      const running = live?.running || pending.length > 0;
      const jobId = live?.running ? live.jobId : remoteJob && (await this.mesh.store.get(remoteJob))?.id;
      const liveState = {
        running, jobId,
        events: live?.running && tail ? live.events : [],
        // Include prompts even on an unchanged cursor. Never forward another
        // process's approvals. Only the owning broker resolves the question id.
        ...(paged && tail && running && !jobId && {
          questions: live?.running ? this.questions?.pending(id) ?? [] : pending.map(q => ({ ...q, job_id: id })),
          approvals: live?.running ? this.approvals?.pending(id) ?? [] : [],
        }),
      };
      if (paged) {
        const before = url.searchParams.has("before") ? Number(url.searchParams.get("before")) : undefined;
        const limit = Number(url.searchParams.get("limit") ?? 30);
        if ((before !== undefined && (!Number.isSafeInteger(before) || before < 0)) || !Number.isSafeInteger(limit) || limit < 1) {
          throw new HttpError(400, "invalid session page");
        }
        return json(res, { ...sessionPage(session, limit, before, url.searchParams.get("cursor")), live: liveState });
      }
      // The workbench already receives the replay via /api/jobs/:id and SSE.
      if (workbench) return json(res, { ...workbenchSession(session), live: { ...liveState, events: [] } });
      const messages = session.messages.map(message => ({ ...message, content: transcriptText(message.content) }));
      return json(res, { ...session, messages, live: liveState });
    }
    throw new HttpError(404, "not found");
  }

  private eventStream(res: ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(`retry: 2000\n\n`);
    this.listeners.add(res);
    res.on("close", () => this.listeners.delete(res));
  }

  private async webAsset(pathname: string, res: ServerResponse): Promise<void> {
    const relativePath = pathname.replace(/^\/+/u, "");
    // Resolve inside dist/web only: the request path is client controlled.
    if (relativePath.includes("..")) throw new HttpError(400, "invalid asset path");
    const body = await readFile(webAssetPath(relativePath)).catch(() => undefined);
    if (!body) throw new HttpError(404, "not found");
    const type = WEB_CONTENT_TYPES[extname(relativePath).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, {
      "content-type": type,
      "content-length": body.length,
      "cache-control": relativePath.includes(".") && /\.[0-9a-f]{8,}\./u.test(relativePath) ? "public, max-age=31536000, immutable" : "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(body);
  }

  private async post(url: URL, req: IncomingMessage, res: ServerResponse, paired: boolean): Promise<void> {
    const { body, files } = await readBody(req, url.pathname === "/api/jobs" || url.pathname === "/api/input");
    const deleteSessionMatch = /^\/api\/sessions\/([^/]+)\/delete$/u.exec(url.pathname);
    if (deleteSessionMatch) {
      const project = url.searchParams.get("project") || this.config.project;
      const id = decodeURIComponent(deleteSessionMatch[1]!);
      const assertInactive = async () => {
        // An older queued/paused job still owns its session; never truncate.
        const jobs = await this.mesh.jobs(Number.POSITIVE_INFINITY, project);
        if (jobs.some(job => job.session_id === id && ["queued", "pending", "working", "paused"].includes(job.status))) {
          throw new HttpError(409, "session belongs to an active or paused job");
        }
        // Recheck live activity after the asynchronous job scan.
        if (await this.sessionBusy(project, id)) throw new HttpError(409, "session is running");
      };
      await assertInactive();
      const shared = sharedHistory(this.config.history, this.config.home);
      const history = shared || SessionHistory.openForDeletion(this.config.history, this.config.home);
      try {
        const store = new SessionStore(this.config.home, history);
        if (!await store.delete(id, project, assertInactive)) {
          // Unsaved live drafts have no JSON record yet.
          if (!liveSessions.get(this.config.home, project, id)) throw new HttpError(404, "unknown session");
          await assertInactive();
          history?.delete(id, project);
        }
        liveSessions.remove(this.config.home, project, id);
        return json(res, { ok: true, id });
      } finally { if (history && !shared) history.close(); }
    }
    if (url.pathname === "/api/permissions") {
      if (!this.desktop) throw new HttpError(403, "仅限本机 Desktop 修改默认设置");
      if (Object.keys(body).length !== 1) throw new HttpError(400, "请一次修改一项权限");
      if (body.trust_codex !== undefined) {
        if (typeof body.trust_codex !== "boolean") throw new HttpError(400, "invalid Codex consent");
        await savePersonalPermissions(this.config.home, { trust_codex: body.trust_codex });
      } else if (body.share_with_phone !== undefined) {
        if (typeof body.share_with_phone !== "boolean") throw new HttpError(400, "invalid phone sharing setting");
        if (body.share_with_phone && !readPersonalPermissions(this.config.home).modeReviewed) {
          throw new HttpError(409, "请先在「默认设置」中确认普通工具权限");
        }
        await savePersonalPermissions(this.config.home, { share_with_phone: body.share_with_phone });
      } else if (body.phone_allow_all_commands !== undefined) {
        if (typeof body.phone_allow_all_commands !== "boolean") throw new HttpError(400, "invalid phone command permission");
        if (body.phone_allow_all_commands && !readPersonalPermissions(this.config.home).allowAllCommands) {
          throw new HttpError(409, "请先在本机 Desktop 开启「允许所有命令」");
        }
        await savePersonalPermissions(this.config.home, { phone_allow_all_commands: body.phone_allow_all_commands });
      } else if (body.forget_model !== undefined) {
        const model = this.config.model;
        if (body.forget_model !== model.id) throw new HttpError(409, "模型已切换，请刷新后重试");
        await forgetModelAddress({ ...this.config, localModelConsent: true }, model);
      } else if (body.allow_all_commands !== undefined) {
        if (typeof body.allow_all_commands !== "boolean") throw new HttpError(400, "invalid command permission");
        if (body.allow_all_commands && readPersonalPermissions(this.config.home).permissionMode !== "allow") {
          throw new HttpError(409, "请先选择普通工具自动放行");
        }
        await savePersonalPermissions(this.config.home, { allow_all_commands: body.allow_all_commands });
      } else if (body.outside !== undefined) {
        const outside = body.outside;
        if (outside !== "off" && outside !== "files" && outside !== "shell" && outside !== "both") throw new HttpError(400, "invalid outside policy");
        const sandbox = withOutsidePolicy(this.config.sandbox ?? defaultSandboxSettings(), outside);
        if (sandbox.askOutsideShell && !canReviewOutsideShell(sandbox)) throw new HttpError(409, "工作区外命令审批仅支持 soft 且未使用系统隔离后端");
        await savePersonalPermissions(this.config.home, { outside });
      } else {
        const mode = body.mode;
        if (mode !== "ask" && mode !== "edits" && mode !== "allow") throw new HttpError(400, "invalid permission mode");
        await savePermissionMode(this.config.home, mode);
      }
      return json(res, { ok: true });
    }
    if (url.pathname === "/api/theme") {
      const theme = typeof body.id === "string" ? findTheme(body.id) : undefined;
      if (!theme) throw new HttpError(400, "unknown theme");
      await saveTheme(this.config.home, theme.id);
      this.config.theme = theme.id;
      return json(res, { active: resolveTheme(theme.id, this.config.themeColors) });
    }
    /**
     * 极简模式 on/off, shared by the desktop button, the browser and the phone.
     *
     * Display only: the running job keeps every event, so switching back mid-run
     * restores the full transcript. Saved to `config.json` so the terminal's
     * `/concise` and this button agree after a restart.
     */
    if (url.pathname === "/api/concise") {
      if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be a boolean");
      await saveConciseMode(this.config.home, body.enabled);
      this.config.concise = body.enabled;
      return json(res, { ok: true, concise: body.enabled });
    }
    if (url.pathname === "/api/update/settings") {
      if (body.check !== undefined && typeof body.check !== "boolean") throw new HttpError(400, "check must be a boolean");
      const skipped = body.skippedVersion;
      if (skipped !== undefined && typeof skipped !== "string") throw new HttpError(400, "skippedVersion must be a string");
      await saveUpdateSettings(this.config.home, {
        ...(typeof body.check === "boolean" ? { check: body.check } : {}),
        ...(typeof skipped === "string" ? { skippedVersion: skipped } : {}),
      });
      this.config.updates = { ...this.config.updates, ...(typeof body.check === "boolean" ? { check: body.check } : {}), ...(typeof skipped === "string" ? { skippedVersion: skipped } : {}) };
      this.updateCache = undefined;
      return json(res, { ok: true, settings: { check: this.config.updates.check, skippedVersion: this.config.updates.skippedVersion } });
    }
    if (url.pathname === "/api/plugins/install") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) throw new HttpError(400, "缺少插件 id");
      const catalog = await this.pluginCatalog(url.searchParams.get("refresh") === "1");
      const entry = catalog.plugins.find(plugin => plugin.id === id);
      if (!entry) throw new HttpError(404, `插件目录里没有 ${id}`);
      return json(res, { ok: true, installed: await installPlugin(this.config.home, entry) });
    }
    if (url.pathname === "/api/plugins/uninstall") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) throw new HttpError(400, "缺少插件 id");
      return json(res, { ok: true, skills: await uninstallPlugin(this.config.home, id) });
    }
    if (url.pathname === "/api/update/install") {
      // The desktop app replaces its own bundle and reopens; that swap belongs
      // to the main process (menu → 检查更新), not to a page that would have to
      // ask the user to quit afterwards.
      const kind = currentKind();
      if (kind !== "cli") throw new HttpError(409, "桌面应用请在菜单里选择「检查更新」");
      if (this.updateInstalling) throw new HttpError(409, "上一个升级还在进行中");
      const check = await checkForUpdate({ currentVersion: VERSION, kind });
      if (!check.artifact || check.status === "current") throw new HttpError(409, `没有可安装的新版本（当前 ${VERSION}）`);
      this.updateInstalling = true;
      try {
        const archive = await downloadUpdate(check.artifact, { home: this.config.home });
        const installed = await installUpdate(check.artifact, archive, { kind, home: this.config.home });
        this.updateCache = undefined;
        return json(res, { ok: true, version: check.artifact.version, target: installed.target, restart: installed.restart });
      } finally {
        this.updateInstalling = false;
      }
    }
    if (url.pathname === "/api/model") {
      const model = this.config.models.find(item => item.id === body.model);
      if (!model) throw new HttpError(400, "unknown model");
      const effort = body.reasoning_effort;
      if (effort !== undefined && effort !== null && !supportedReasoningEfforts(model).some(value => value === effort)) {
        throw new HttpError(400, "unsupported reasoning effort for this model");
      }
      const selected = effort === undefined ? model : { ...model, reasoningEffort: effort === null ? undefined : effort as typeof model.reasoningEffort };
      await savePreferredModel(this.config.home, model.id, effort as typeof model.reasoningEffort | null);
      this.config.models = this.config.models.map(item => item.id === selected.id ? selected : item);
      this.config.model = selected;
      return json(res, { ok: true });
    }
    if (url.pathname === "/api/models/active") {
      const requested = String(body.id || body.model || "").trim();
      const found = this.config.models.find(model => model.id === requested || model.model === requested);
      if (!found) throw new HttpError(404, "unknown model");
      // Jobs snapshot config.model when they start, so switching here applies to
      // the next task without disturbing one already running.
      this.config.model = found;
      try { await savePreferredModel(this.config.home, found.id, found.reasoningEffort); }
      catch (error) { throw new HttpError(500, `could not save model choice: ${error instanceof Error ? error.message : String(error)}`); }
      return json(res, { ok: true, model_id: found.id, model: found.model, provider: found.provider, name: found.name });
    }
    if (url.pathname === "/api/providers") {
      const name = typeof body.name === "string" ? body.name : "";
      const baseUrl = typeof body.base_url === "string" ? body.base_url
        : typeof body.baseUrl === "string" ? body.baseUrl : "";
      const apiKey = typeof body.api_key === "string" ? body.api_key
        : typeof body.apiKey === "string" ? body.apiKey : "";
      const apiRaw = typeof body.api === "string" ? body.api : "";
      const api = apiRaw === "anthropic" || apiRaw === "responses" ? apiRaw : "openai";
      const modelsRaw = body.models;
      const models = Array.isArray(modelsRaw) ? modelsRaw.map(String)
        : typeof modelsRaw === "string" ? modelsRaw.split(/[\n,]/).map(value => value.trim()).filter(Boolean) : [];
      try {
        const result = await addProvider(this.config.home, { name, baseUrl, api, apiKey, models }, { workspace: this.config.workspace });
        // Re-read the config so the new provider's models appear in the picker
        // without restarting luban; a running job keeps its snapshot.
        const fresh = loadConfig({ workspace: this.config.workspace, home: this.config.home });
        this.config.models = fresh.models;
        this.config.providerEndpoints = fresh.providerEndpoints;
        if (!fresh.models.some(model => model.id === this.config.model.id)) this.config.model = fresh.model;
        return json(res, { ok: true, ...result });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    }
    if (url.pathname === "/api/codex/quota/reset") {
      if (this.config.model.provider !== "codex") throw new HttpError(409, "当前模型不是 Codex");
      const request = codexResetRequest(body);
      if (request.error) throw new HttpError(400, request.error);
      // One consume at a time: a second click must not spend a second card.
      if (this.codexResetting) throw new HttpError(409, "正在处理另一个重置请求，请稍后查看额度");
      this.codexResetting = true;
      try {
        const result = await consumeCodexReset(request.creditId, undefined, request.requestId);
        // The card is gone now, so cached window percentages are already stale.
        this.codexQuota.invalidate();
        return json(res, { ok: true, outcome: result.outcome, message: formatCodexResetOutcome(result.outcome),
          quota: await this.codexQuota.read() });
      } catch (error) {
        throw new HttpError(502, `重置结果不确定：${error instanceof Error ? error.message : String(error)}。请先刷新额度确认，再决定是否重试。`);
      } finally {
        this.codexResetting = false;
      }
    }
    if (url.pathname === "/api/projects") {
      const rawPath = typeof body.path === "string" ? body.path.trim() : "";
      const requested = cleanProjectName(body.name);
      if (!rawPath && !requested) throw new HttpError(400, "请提供工作区名称或电脑目录");
      let workspace: string;
      if (rawPath) {
        if (!isAbsolute(rawPath)) throw new HttpError(400, "请填写电脑上的绝对路径，例如 /home/me/project");
        const resolved = resolve(rawPath);
        if (parse(resolved).root === resolved) throw new HttpError(400, "不能把文件系统根目录注册为工作区");
        try { workspace = await realpath(resolved); }
        catch { throw new HttpError(400, "目录不存在或无法读取"); }
        const info = await stat(workspace).catch(() => undefined);
        if (!info?.isDirectory()) throw new HttpError(400, "路径不是目录");
      } else {
        const target = join(this.config.mesh.workspacesDir, requested);
        const configured = this.config.mesh.projects[requested];
        if (configured && resolve(configured) !== resolve(target)) {
          throw new HttpError(409, `项目“${requested}”已存在：${configured}`);
        }
        await mkdir(target, { recursive: true });
        workspace = await realpath(target);
      }
      // A scratch directory never becomes a durable workspace: it is what every
      // probe leaves behind, and it can only clutter every phone that asks this
      // node what it has. Explicit opt-in exists for harnesses that add temp dirs.
      if (process.env.LUBAN_ALLOW_TEMP_WORKSPACES !== "1" && isTransientWorkspace(workspace)) {
        throw new HttpError(400, "临时目录不能作为工作区，请选择要长期保留的目录");
      }
      // Registering the same directory twice should select it, not create a
      // second project id that points at the same files.
      const already = Object.entries(this.config.mesh.projects)
        .find(([, path]) => resolve(path) === workspace);
      if (already) return json(res, { ok: true, project: already[0], workspace, created: false });
      let name = requested || cleanProjectName(basename(workspace));
      if (!name) throw new HttpError(400, "无法从目录名生成项目名称，请指定名称");
      if (this.config.mesh.projects[name]) {
        if (requested) throw new HttpError(409, `项目“${name}”已被其他目录使用`);
        name = uniqueProjectName(this.config.mesh.projects, name, workspace);
      }
      await saveProject(this.config.home, name, workspace);
      this.config.mesh.projects = { ...this.config.mesh.projects, [name]: workspace };
      this.mesh.registerProject(name, workspace);
      return json(res, { ok: true, project: name, workspace, created: !rawPath });
    }
    if (url.pathname === "/api/computer") {
      const control = computerControl({ home: this.config.home, workspace: this.config.workspace });
      if (body.stop === true) {
        await control.requestStop();
        return json(res, { ok: true, enabled: false, stopped: true });
      }
      if (body.enabled === true) {
        if (!computerSupported()) throw new HttpError(400, unsupportedReason());
        await control.begin(typeof body.label === "string" ? body.label : undefined);
        return json(res, { ok: true, enabled: true });
      }
      await control.end();
      return json(res, { ok: true, enabled: false });
    }
    if (url.pathname === "/api/jobs") {
      const interaction = String(body.interaction || "auto");
      const project = String(body.project_id || this.config.project);
      const requestedSession = typeof body.session_id === "string" ? body.session_id.trim() : "";
      if (requestedSession && liveSessions.status(this.config.home, project, requestedSession)?.running) {
        throw new HttpError(409, "session is running in the terminal");
      }
      // A continuation must reuse the session's own workspace, not the project
      // mapping: sessions record the directory the Agent actually worked in.
      const store = new SessionStore(this.config.home, sharedHistory(this.config.history, this.config.home));
      const continued = requestedSession ? await store.load(requestedSession, project) : undefined;
      if (requestedSession && !continued) throw new HttpError(404, "unknown session");
      if (requestedSession && await this.sessionBusy(project, requestedSession)) {
        throw new HttpError(409, "session is running in the terminal");
      }
      // A saved session may point elsewhere, and workspaceFor can create an
      // unregistered project. Only bind explicit phone turns to known directories.
      const registered = project === this.config.project ? this.config.workspace
        : Object.hasOwn(this.config.mesh.projects, project) ? this.config.mesh.projects[project] : undefined;
      const knownMode = body.mode === "agent" || body.mode === "personal" || body.mode === "read" || body.mode === "chat" || body.mode === "edits";
      const phoneWorkspace = paired && body.interaction === "on" && knownMode && registered
        && (!continued || resolve(continued.workspace) === resolve(registered)) ? resolve(registered) : undefined;
      let mode: WebJobMode = body.mode === "chat" || body.mode === "read" || body.mode === "edits" ? body.mode : "agent";
      let phoneCommandGrantId: string | undefined;
      if (body.mode === "personal" && body.interaction === "on") {
        if (this.desktop && project === this.config.project) mode = "personal";
        else if (paired) {
          if (continued?.webMode === "chat") mode = "chat";
          else if (continued?.mode === "ask" || continued?.webMode === "read") mode = "read";
          else if (phoneWorkspace) {
            const saved = readPersonalPermissions(this.config.home);
            if (saved.shareWithPhone) {
              mode = "personal";
              phoneCommandGrantId = saved.phoneCommandGrantId;
            }
          }
        }
      }
      const preset = mode !== "chat" && (body.preset === "ptc" || body.preset === "minimal" || body.preset === "creator") ? body.preset : undefined;
      const instruction = String(body.instruction || "");
      let target = continued;
      if (body.restart_at !== undefined) {
        if (!instruction.trim()) throw new HttpError(400, "empty instruction");
        const index = body.restart_at;
        if (!continued || typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
          throw new HttpError(400, "invalid restart point");
        }
        if (continued.updatedAt !== body.session_updated_at) throw new HttpError(409, "会话已更新，请重新选择问题");
        const question = continued.messages[index];
        if (question?.role !== "user" || question.name === "output-limit") throw new HttpError(400, "invalid restart point");
        const messages = continued.messages.slice(0, index);
        target = messages.some(message => message.role !== "system")
          ? store.create(continued.project, continued.workspace, continued.mode, this.config.model.id, messages)
          : undefined;
        if (target) await store.save(target);
      }
      const workspace = continued?.workspace ?? await this.mesh.workspaceFor(project);
      const job = await withImageUploads(this.config.home, workspace, files, images => this.mesh.submitLocalJob({
        instruction, workspace, images, mode, preset,
        project,
        title: String(body.title || ""),
        kind: String(body.kind || "task"),
        ...(target ? { session_id: target.id } : {}),
      }));
      const interactive = interaction !== "off" && Boolean(this.approvals);
      this.submissions.set(job.id, { mode, interactive, phoneWorkspace, phoneCommandGrantId });
      return json(res, { ok: true, job_id: job.id, status: job.status, interactive, mode });
    }
    const cancelMatch = /^\/api\/jobs\/([^/]+)\/cancel$/u.exec(url.pathname);
    const resumeMatch = /^\/api\/jobs\/([^/]+)\/resume$/u.exec(url.pathname);
    if (url.pathname === "/api/input") {
      // A follow-up typed while the agent is already working must reach that
      // run instead of starting (or ending) a task: the inbox promotes it at
      // the next step boundary, exactly like a line typed in the terminal.
      const id = String(body.job_id || "").trim();
      const text = String(body.text || "").trim();
      const delivery = String(body.delivery || "steer") === "queue" ? "queue" : "steer";
      if (!id) throw new HttpError(400, "missing job_id");
      if (!text) throw new HttpError(400, "empty text");
      if (text.length > 8000) throw new HttpError(400, "text is too long");
      const job = files.length ? await this.mesh.store.get(id) : undefined;
      if (files.length && !job) throw new HttpError(404, "unknown job");
      try {
        const { input_id } = await withImageUploads(this.config.home, job?.workspace ?? this.config.workspace, files,
          images => this.mesh.steerJob(id, text, delivery, images, paired));
        return json(res, { ok: true, job_id: id, input_id, delivery });
      } catch (error) {
        if (error instanceof InvalidImageError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new HttpError(message === "unknown job" ? 404 : 409, message);
      }
    }
    if (resumeMatch) {
      const id = decodeURIComponent(resumeMatch[1]!);
      if (!await this.mesh.store.get(id)) throw new HttpError(404, "unknown job");
      try {
        const job = await this.mesh.resumeLocalJob(id);
        return json(res, { ok: true, job_id: job.id, status: job.status });
      } catch (error) { throw new HttpError(409, error instanceof Error ? error.message : String(error)); }
    }
    if (cancelMatch) {
      const id = decodeURIComponent(cancelMatch[1]!);
      if (!await this.mesh.store.get(id)) throw new HttpError(404, "unknown job");
      this.approvals?.denyAll(id);
      this.questions?.cancelAll(id);
      if (!await this.mesh.cancelLocalJob(id, "cancelled from Node web workspace")) throw new HttpError(409, "job is already finished");
      return json(res, { ok: true, job_id: id, status: "cancelled" });
    }
    if (url.pathname === "/api/approvals") {
      const broker = this.approvals;
      if (!broker) throw new HttpError(409, "interactive approval is not enabled on this server");
      const id = String(body.id || "");
      if (!paired) this.checkPromptAccess(broker.pending(), id);
      const decision = String(body.decision || "deny") as ApprovalDecision;
      if (decision === "remember_model") {
        if (!this.desktop) throw new HttpError(403, "只能在本机记住模型地址");
      } else if (decision === "task_directory") {
        if (!this.desktop) throw new HttpError(403, "只能在本机 Desktop 授权任务目录");
      } else if (!["once", "tool", "always", "deny"].includes(decision)) throw new HttpError(400, "decision must be once|tool|always|deny");
      if (!broker.decide(id, decision)) throw new HttpError(404, "unknown or already settled approval request");
      return json(res, { ok: true, id, decision });
    }
    if (url.pathname === "/api/questions") {
      if (!this.questions) throw new HttpError(409, "interactive questions are not enabled on this server");
      const id = String(body.id || "");
      if (!paired) this.checkPromptAccess(this.questions.pending(), id);
      const answer = String(body.answer || "").trim();
      if (!answer || answer.length > 2000) throw new HttpError(400, "answer must be 1–2000 characters");
      if (!this.questions.answer(id, answer)) {
        const delivered = this.questionScope && await answerSharedQuestion(
          this.config.home, id, answer, this.questionScope === "workspace" ? this.config.workspace : undefined,
        ).catch(() => {
          throw new HttpError(503, "无法确认任务是否收到回答，请刷新后核对");
        });
        if (!delivered) throw new HttpError(404, "unknown or already answered question");
      }
      return json(res, { ok: true, id });
    }
    if (!this.mesh.isServing() && ["/api/sync", "/api/chat", "/api/contacts", "/api/ping", "/api/status", "/api/handoff"].includes(url.pathname)) {
      throw new HttpError(403, "局域网协作未开启；如需协作，请设置 LUBAN_MESH_TOKEN 并使用 --mesh 启动");
    }
    if (url.pathname === "/api/sync") {
      const peer = String(body.peer || "").trim();
      const direction = String(body.direction || "push").toLowerCase();
      const project = String(body.project_id || this.config.project);
      const mode = String(body.mode || this.config.mesh.syncMode) as SyncMode;
      if (!peer) throw new HttpError(400, "missing peer");
      if (!["push", "pull"].includes(direction)) throw new HttpError(400, "direction must be push|pull");
      if (!["auto", "git", "chunk"].includes(mode)) throw new HttpError(400, "mode must be auto|git|chunk");
      const workspace = body.workspace ? resolve(String(body.workspace)) : await this.mesh.workspaceFor(project);
      const output = direction === "push"
        ? await this.mesh.syncPush(peer, project, workspace, mode)
        : await this.mesh.syncPull(peer, project, workspace, mode);
      return json(res, { ok: true, output });
    }
    if (url.pathname === "/api/chat") {
      const output = await this.mesh.message(String(body.peer || ""), String(body.message || ""));
      return json(res, { ok: true, output });
    }
    if (url.pathname === "/api/contacts") {
      const name = String(body.name || "").trim();
      const host = String(body.host || "127.0.0.1").trim();
      const port = Number(body.port || this.config.mesh.port);
      const udpPort = Number(body.udp_port || body.udpPort || 0);
      if (!name) throw new HttpError(400, "missing name");
      if (!host) throw new HttpError(400, "missing host");
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, "invalid TCP port");
      if (!Number.isInteger(udpPort) || udpPort < 0 || udpPort > 65535) throw new HttpError(400, "invalid UDP port");
      await this.mesh.addContact({ name, host, port, udpPort, note: String(body.note || "") });
      return json(res, { ok: true });
    }
    if (url.pathname === "/api/ping") return json(res, { ok: true, output: await this.mesh.ping(String(body.peer || "")) });
    if (url.pathname === "/api/status") return json(res, await this.mesh.status(String(body.peer || "")));
    if (url.pathname === "/api/handoff") {
      const output = await this.mesh.handoff(
        String(body.peer || ""),
        String(body.instruction || ""),
        String(body.project_id || this.config.project),
        Math.max(30, Math.min(3600, Number(body.timeout || 300))),
      );
      return json(res, { ok: true, output });
    }
    throw new HttpError(404, "not found");
  }
}

export type { JobStreamRecord };
