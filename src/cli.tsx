#!/usr/bin/env node
// Must stay first: it fixes the color level before Ink (and chalk) load.
import "./ui/terminal-boot.js";
import "./runtime-env.js";
import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { createInterface as createCallbackInterface } from "node:readline";
import { createInterface } from "node:readline/promises";
import { existsSync, readFileSync } from "node:fs";
import process from "node:process";
import { Command } from "commander";
import type { AgentRunner } from "./core/agent.js";
import { readGlobalConfig, record } from "./core/config-file.js";
import type { MeshRuntime } from "./core/mesh/runtime.js";
import { flushUsageStatsOnExit, scheduleUsageFlush } from "./core/usage-stats.js";
import type { AgentEvent, ChatMessage, LubanConfig, ToolDefinition } from "./core/types.js";
import { reasoningShare } from "./core/run-metrics.js";
import { extractFinalAnswer } from "./core/reasoning.js";
import type { LubanWebServer } from "./web/server.js";
import { ApprovalBroker } from "./web/approval.js";
import { QuestionBroker } from "./web/question.js";
import type { TunnelClient } from "./web/tunnel.js";
import { generateToken } from "./web/auth.js";
import { instanceDeviceId } from "./web/device-id.js";
import { readDeviceStatus } from "./web/device-status.js";
import { watchParent } from "./web/parent-watch.js";
import { relayLaunchSettings } from "./web/relay-launch.js";
import { relayOrigin, RELAY_AUTOCONNECT, RELAY_PERMISSIONS } from "./web/relay-access.js";
import { installProcessGuard } from "./core/process-guard.js";
import { openWorkspace, WorkspaceSwitch } from "./core/workspace-switch.js";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { basename, join } from "node:path";

import { VERSION } from "./version.js";

interface CliOptions {
  fleet?: string;
  createWorkspace?: string;
  resume?: string | boolean;
  model?: string;
  backend?: string;
  yes?: boolean;
  prompt?: string;
  mesh?: boolean;
  meshName?: string;
  meshPort?: number;
  webHost?: string;
  webPort?: number;
  planning?: string;
  theme?: string;
  thinking?: string;
  token?: string;
}

interface DaemonOptions {
  host: string;
  port: number;
  model?: string;
  yes?: boolean;
  mesh?: boolean;
  meshName?: string;
  meshPort?: number;
  token?: string;
  relay?: string;
  relayCa?: string;
  relayDeviceToken?: string;
  remote?: boolean;
  parentPid?: number;
  /** Set by `luban daemon`: publish state and outlive the terminal that asked. */
  daemonChild?: boolean;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Addresses a phone on the same network will dial, for the LAN certificate's
 * SANs: the loopback plus every non-internal IPv4 the machine advertises. When
 * the relay binds a specific host, that host is included too.
 */
function lanAddresses(bindHost: string): string[] {
  const hosts = new Set<string>(["127.0.0.1", "localhost"]);
  if (!LOOPBACK.has(bindHost) && !["0.0.0.0", "::"].includes(bindHost)) hosts.add(bindHost);
  for (const info of Object.values(networkInterfaces())) {
    for (const entry of info || []) {
      if (entry.family === "IPv4" && !entry.internal) hosts.add(entry.address);
    }
  }
  return [...hosts];
}

/** Phone-visible label: host name plus the project folder that instance serves. */
function relayNodeName(nodeName: string, workspace: string): string {
  const folder = basename(workspace);
  return folder && folder !== nodeName ? `${nodeName} · ${folder}` : nodeName;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8").trim();
}

function headlessEvent(event: AgentEvent, concise = false): void {
  // 极简模式 (`/concise on`, `concise: true`): the tool log on stderr is the
  // process the user asked to skip; a failed run still has to say so.
  if (concise && event.type !== "error") return;
  if (event.type === "tool-start") process.stderr.write(`◇ ${event.name}\n`);
  if (event.type === "tool-end") process.stderr.write(`${event.ok ? "✓" : "✗"} ${event.name} ${(event.elapsedMs / 1000).toFixed(2)}s\n`);
  if (event.type === "error") process.stderr.write(`error: ${event.text}\n`);
}

function oneLine(value: string, limit = 200): string {
  const flat = value.trim().replaceAll(/\s+/gu, " ");
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

async function runHeadless(config: LubanConfig, prompt: string, mesh?: MeshRuntime, resume?: string): Promise<number> {
  process.stderr.write(`luban v${VERSION}\n`);
  const [{ AgentRunner, initialMessages, sessionProfile }, { expandAtMentions }, { SessionStore }, { sharedHistory }] = await Promise.all([
    import("./core/agent.js"), import("./core/mentions.js"), import("./core/session-store.js"), import("./core/session-history.js"),
  ]);
  const store = new SessionStore(config.home, sharedHistory(config.history, config.home));
  const saved = resume ? await store.load(resume, config.project, config.workspace) : undefined;
  if (resume !== undefined && !saved) {
    process.stderr.write(`Session not found in this workspace: ${resume}\n`);
    return 2;
  }
  const profile = sessionProfile(saved ?? { mode: "agent" });
  const images = profile.options.toolset === "chat" ? [] : (await expandAtMentions(config.workspace, prompt, true)).images;
  const messages = saved?.messages ?? initialMessages(config.workspace, config.model.name, config.planning,
    config.kev?.mode, config.sandbox?.allowOutsideWorkspace === true);
  messages.push({ role: "user", content: prompt, ...(images.length ? { images } : {}) });
  const session = saved ?? store.create(config.project, config.workspace, "agent", config.model.id, messages);
  session.model = config.model.id;
  // Restore restrictions, not the old job's grants. Approvals are local to this invocation.
  const runner = new AgentRunner(config, undefined, mesh, 0, profile.options);
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("interrupted"));
  process.once("SIGINT", interrupt);
  try {
    const result = await runner.run(
      messages,
      profile.mode,
      controller.signal,
      (event) => headlessEvent(event, config.concise),
      async () => config.permissionMode === "allow" ? "always" : "deny",
      () => store.save(session),
    );
    session.messages = result.messages;
    session.performance = result.metrics;
    await store.save(session);
    // 极简模式 prints the conclusion, not the narration before it.
    process.stdout.write(`${config.concise ? extractFinalAnswer(result.text) || result.text.trim() : result.text.trim()}\n`);
    // Same accounting the TUI shows, so headless runs are measurable too.
    process.stderr.write(`[${result.steps} steps · ${result.modelCalls} model calls · ${(result.elapsedMs / 1000).toFixed(1)}s · ${(result.elapsedMs / Math.max(1, result.modelCalls) / 1000).toFixed(1)}s/call]\n`);
    if (result.metrics) {
      const timing = result.metrics;
      process.stderr.write(`[model ${(timing.modelMs / 1000).toFixed(1)}s · tools cumulative ${(timing.toolMs / 1000).toFixed(1)}s · approval ${(timing.approvalMs / 1000).toFixed(1)}s · ${timing.compactions} compactions]\n`);
      const hot = reasoningShare(timing);
      if (hot) process.stderr.write(`[思考 ${hot.reasoning} token 占输出 ${Math.round(hot.share * 100)}%；最慢一次第 ${hot.index} 次调用 ${(hot.ms / 1000).toFixed(0)}s，占模型时间 ${Math.round(hot.ms / Math.max(1, timing.modelMs) * 100)}% — 单次太慢时先试 --thinking off]\n`);
    }
    return result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    runner.close();
    process.removeListener("SIGINT", interrupt);
  }
}

async function workspaceExists(workspace: string): Promise<boolean> {
  try { await access(workspace); return true; } catch { return false; }
}

// Reuse the active run's settings on exit. Administrative subcommands should
// not load providers, seed a workspace or wait for a stats upload just to quit.
let runConfig: LubanConfig | undefined;

async function waitForShutdown(disabled?: AbortSignal): Promise<void> {
  await new Promise<void>((resolveShutdown) => {
    const done = () => {
      process.removeListener("SIGINT", done);
      process.removeListener("SIGTERM", done);
      disabled?.removeEventListener("abort", done);
      resolveShutdown();
    };
    if (disabled?.aborted) return done();
    disabled?.addEventListener("abort", done, { once: true });
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
}

async function runDaemon(argv: string[], webMode: boolean, gui = false): Promise<number> {
  const program = new Command();
  program
    .name(gui ? "luban gui" : webMode ? "luban web" : "luban serve")
    .description(gui ? "Open luban chat in your browser" : webMode ? "Run the native Node mesh and browser workspace" : "Run the native Node mesh daemon")
    .version(VERSION)
    .argument("[path]", "workspace directory", process.cwd())
    .option("-m, --model <provider/model>", "override the active model")
    .option("--host <host>", "HTTP bind host", "127.0.0.1")
    .option("--port <port>", "HTTP port (0 chooses a free port)", (value) => Number(value), gui ? 0 : 8642)
    .option("--mesh", "enable trusted LAN peers to run jobs and sync files (requires LUBAN_MESH_TOKEN)")
    .option("--no-mesh", "disable LAN TCP/UDP while keeping local Web jobs")
    .option("--mesh-name <name>", "override this mesh node name")
    .option("--mesh-port <port>", "override the mesh TCP port", (value) => Number(value))
    .option("-y, --yes", "accepted for parity; unattended jobs cannot approve tool requests")
    .option("--token <token>", "browser access token (or LUBAN_WEB_TOKEN; generated for non-loopback binds)")
    .option("--relay <url>", "dial out to a luban relay so a phone on the internet can reach this workspace")
    .option("--relay-device-token <token>", "account device-enrollment token (or LUBAN_RELAY_DEVICE_TOKEN)")
    .option("--relay-ca <path>", "PEM CA to trust when the relay URL is https with a self-signed certificate")
    .option("--remote", "use the remote relay settings from ~/.luban/config.json")
    .option("--parent-pid <pid>", "exit when this parent process goes away (headless backend under the desktop app)", (value) => Number(value))
    .option("--daemon-child", "hidden: started by `luban daemon`, publishes ~/.luban/daemon/state.json and outlives this terminal")
    .showHelpAfterError();
  program.parse(argv, { from: "user" });
  const workspace = (program.args[0] ?? process.cwd()) as string;
  const options = program.opts<DaemonOptions>();
  if (!await workspaceExists(workspace)) {
    process.stderr.write(`workspace does not exist: ${workspace}\n`);
    return 2;
  }
  process.stderr.write(`luban v${VERSION}\n`);
  const [{ loadConfig }, { MeshRuntime }, { configureRemoteJobs }, { clearDaemonStateIfOwner, writeDaemonState }] = await Promise.all([
    import("./core/config.js"), import("./core/mesh/runtime.js"), import("./core/mesh/agent-runner.js"), import("./web/daemon.js"),
  ]);
  const config = loadConfig({
    workspace, model: options.model, allow: options.yes, mesh: options.mesh ?? (gui ? false : undefined),
    meshName: options.meshName, meshPort: options.meshPort, seedDefaults: true,
  });
  runConfig = config;
  if (!webMode && !config.mesh.enabled) {
    process.stderr.write("局域网协作默认关闭。请设置 LUBAN_MESH_TOKEN 并运行 luban serve --mesh。\n");
    return 2;
  }
  // A backend started by the desktop app is useless once that app exits; without
  // this it outlives its window and the phone lists one ghost device per run.
  if (options.parentPid !== undefined) {
    // The window that owned this backend is gone: upload the last numbers
    // before the process disappears, or the phone's dashboard quietly loses a run.
    watchParent(options.parentPid, {
      exit: (code) => {
        void flushUsageStatsOnExit({ home: config.home, settings: config.usageStats })
          .catch(() => "failed")
          .finally(() => process.exit(code));
      },
    });
  }
  const mesh = new MeshRuntime(config);
  // One broker serves both callers: the HTTP layer answers prompts for
  // browser-driven jobs. Unattended jobs cannot answer prompts.
  const approvals = new ApprovalBroker();
  const questions = new QuestionBroker();
  configureRemoteJobs(mesh, config, undefined, {
    approve: (tool, args, jobId) => approvals.request(jobId, tool, args),
    askUser: (jobId, question, signal) => questions.request(jobId, question, signal),
    isInteractive: jobId => Boolean(web?.isInteractiveJob(jobId)),
    modeFor: jobId => web?.jobMode(jobId) ?? "agent",
    isDesktopJob: (jobId, workspace) => web?.isDesktopJob(jobId, workspace) ?? false,
    isPhoneJob: (jobId, workspace) => web?.isPhoneJob(jobId, workspace) ?? false,
    personalPermissions: (jobId, workspace) => web?.personalPermissions(jobId, workspace),
  });
  let web: LubanWebServer | undefined;
  let tunnel: TunnelClient | undefined;
  let stopFleet: (() => void) | undefined;
  let daemonStateWritten = false;
  try {
    await mesh.start({ backgroundRecovery: webMode });
    const announcedJobs = new Set<string>();
    const openText = new Map<string, "delta" | "thinking">();
    const closeText = (id: string): void => {
      if (openText.has(id)) process.stdout.write("\n");
      openText.delete(id);
    };
    mesh.onEvent((event) => {
      // The GUI owns the transcript; keep private chat and tool output out of the launcher.
      if (gui) return;
      if (event.type === "chat") {
        const outbound = event.from === config.mesh.nodeName;
        process.stdout.write(`\n${outbound ? "📤 mesh message to" : "📨 mesh message from"} ${outbound ? event.message.to : event.from}: ${event.text}\n`);
      }
      if (event.type === "job-log") {
        if (event.level !== "tool") process.stdout.write(`   [${event.level}] ${oneLine(event.message, 160)}\n`);
        return;
      }
      if (event.type === "job-event") {
        const step = event.event;
        if (step.kind === "delta" || step.kind === "thinking") {
          if (openText.get(event.id) !== step.kind) {
            closeText(event.id);
            process.stdout.write(`   ${step.kind === "thinking" ? "💭" : "↳"} `);
            openText.set(event.id, step.kind);
          }
          process.stdout.write(step.text);
          return;
        }
        closeText(event.id);
        if (step.kind === "model-call") process.stdout.write(`   ◇ model call ${step.index}\n`);
        if (step.kind === "status") process.stdout.write(`   · ${step.text}\n`);
        if (step.kind === "tool-start") process.stdout.write(`   ◇ ${step.name}: ${step.summary || JSON.stringify(step.args)}\n`);
        if (step.kind === "tool-end") {
          process.stdout.write(`   ${step.ok ? "✓" : "✗"} ${step.name} ${(step.elapsedMs / 1000).toFixed(2)}s\n`);
          if (step.preview) process.stdout.write(`${step.preview}\n`);
          if (step.editPreview && step.editPreview !== step.preview) process.stdout.write(`${step.editPreview}\n`);
        }
        if (step.kind === "error") process.stdout.write(`   ✗ ${step.text}\n`);
        return;
      }
      if (event.type !== "job") return;
      const job = event.job;
      closeText(job.id);
      const local = job.source === config.mesh.nodeName;
      if (!announcedJobs.has(job.id)) {
        announcedJobs.add(job.id);
        process.stdout.write(`\n📥 mesh task ${job.id} ${local ? "(local)" : `from ${job.source}`}: ${oneLine(job.instruction)}\n`);
      }
      if (job.status === "done") {
        process.stdout.write(`✅ mesh task ${job.id} ${local ? "(local)" : `from ${job.source}`} done: ${oneLine(job.result) || "(no output)"}\n`);
        announcedJobs.delete(job.id);
      } else if (job.status === "failed") {
        process.stdout.write(`✗ mesh task ${job.id} ${local ? "(local)" : `from ${job.source}`} failed: ${oneLine(job.error)}\n`);
        announcedJobs.delete(job.id);
      } else if (job.status === "cancelled") {
        process.stdout.write(`⊘ mesh task ${job.id} ${local ? "(local)" : `from ${job.source}`} cancelled\n`);
        announcedJobs.delete(job.id);
      }
    });
    if (webMode) {
      const { LubanWebServer } = await import("./web/server.js");
      // Reaching the Web API from another machine means reaching an agent that
      // runs shell commands, so a non-loopback bind without a token would make
      // the workspace world-writable. One is generated instead of refused, and
      // printed with the link that carries it.
      const exposed = !LOOPBACK.has(options.host);
      // The daemon and local GUI can answer questions owned by other processes.
      // Never expose that capability through an unauthenticated web server.
      const token = options.token?.trim() || process.env.LUBAN_WEB_TOKEN?.trim() || (exposed || options.daemonChild || options.remote || gui ? generateToken() : undefined);
      // An arbitrary relay also arrives over loopback. Only the private desktop
      // can change permissions; the built-in phone backend may follow them.
      const externalRelay = Boolean(options.relay || options.relayDeviceToken);
      const localWindow = !options.daemonChild && !externalRelay && !options.remote && !exposed;
      const desktop = options.parentPid === process.ppid && localWindow;
      web = new LubanWebServer(config, mesh, {
        host: options.host, port: options.port, approvals, questions, token, desktop,
        phone: Boolean((options.daemonChild || options.remote) && !externalRelay),
        workspaceQuestions: gui && localWindow,
        publishQuestions: externalRelay || exposed ? "computer" : true,
      });
      const url = await web.start();
      if (options.daemonChild) {
        // Published before anything else so a waiting `ensureDaemon` can connect
        // as soon as the port is up, not after the relay finishes dialling out.
        writeDaemonState(config.home, {
          pid: process.pid, port: web.port, token: token ?? "", workspace: config.workspace,
          host: options.host, startedAt: Date.now(), version: VERSION,
        });
        daemonStateWritten = true;
        // Only the built-in persistent backend may own a saved receiver. An
        // ordinary web window, --relay override or phone request cannot opt in.
        if (options.remote && !externalRelay && !options.relayCa) {
          const { startFleetDaemon } = await import("./web/fleet-daemon.js");
          stopFleet = startFleetDaemon(config.home, message => process.stderr.write(`Fleet: ${message}\n`));
        }
      }
      process.stdout.write(`luban web ${url}\n`);
      if (gui) {
        const { openExternal } = await import("./ui/links.js");
        const chatUrl = token ? `${url}?token=${encodeURIComponent(token)}` : url;
        if (!await openExternal(chatUrl)) process.stderr.write(`请在浏览器打开 ${chatUrl}\n`);
      }
      process.stdout.write(`workspace ${config.workspace}\nmesh ${config.mesh.enabled ? `${config.mesh.nodeName}:${config.mesh.port}` : "disabled"}\n`);
      if (web.requiresToken && !options.daemonChild) {
        process.stdout.write(`手机/浏览器控制台 ${url}m/?token=${encodeURIComponent(token!)}\n`);
      }
      const relay = relayLaunchSettings(config, {
        relay: options.relay,
        relayDeviceToken: options.relayDeviceToken,
        relayCa: options.relayCa,
        remote: options.remote,
      });
      if (relay) {
        const explicit = Boolean(options.relay);
        if (!relay.relayUrl) {
          process.stderr.write("手机远控未启动：remote.relay_url 为空。\n");
          if (explicit) return 2;
        } else if (!relay.deviceToken) {
          process.stderr.write(explicit
            ? "--relay requires --relay-device-token or LUBAN_RELAY_DEVICE_TOKEN; sign in with luban login relay for persistent access\n"
            : `手机远控未启动：缺少 ${config.remote.deviceTokenEnv}，请用 luban login relay 绑定本机。\n`);
          if (explicit) return 2;
        } else {
          // Node's TLS `ca` option wants the PEM body, not a path: read the file
          // the operator pointed at, and fail loudly if it is not there rather
          // than fall back to the system store and reject the self-signed relay.
          let relayCa: string | undefined;
          if (relay.relayCa) {
            if (!existsSync(relay.relayCa)) {
              process.stderr.write(`relay CA file does not exist: ${relay.relayCa}\n`);
              if (explicit) return 2;
            } else {
              relayCa = readFileSync(relay.relayCa, "utf8");
            }
          }
          if (!relay.relayCa || relayCa) {
            // The tunnel proxies to the loopback port the server actually bound,
            // which may differ from --port when 0 was requested.
            const { TunnelClient } = await import("./web/tunnel.js");
            tunnel = new TunnelClient({
              home: config.home,
              relayUrl: relay.relayUrl,
              deviceToken: relay.deviceToken,
              deviceId: instanceDeviceId(config.home, config.workspace),
              status: () => readDeviceStatus(config, mesh),
              localPort: web.port,
              localHost: "127.0.0.1",
              localToken: web.pairedPhoneToken ?? token,
              name: relayNodeName(config.mesh.nodeName, config.workspace),
              version: VERSION,
              workspace: config.workspace,
              projects: mesh.projectMap(),
              relayCa,
              log: (message) => process.stderr.write(`relay: ${message}\n`),
            });
            await tunnel.start();
          }
        }
      }
      if (exposed) {
        process.stderr.write("warning: Web API is exposed beyond localhost; every request needs the access token\n");
      }
    } else {
      process.stdout.write(`luban ${config.mesh.nodeName} serving mesh TCP ${config.mesh.host}:${config.mesh.port} UDP ${config.mesh.udpPort}\n`);
    }
    await waitForShutdown();
    return 0;
  } catch (error) {
    process.stderr.write(`${webMode ? "web" : "serve"} startup failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  } finally {
    stopFleet?.();
    tunnel?.stop();
    await web?.stop();
    await mesh.stop();
    // Only if the file still names this process: a replacement daemon may have
    // published its own address while this one was shutting down.
    if (daemonStateWritten) clearDaemonStateIfOwner(config.home, process.pid);
  }
}

/**
 * `luban relay` — the public half of the phone link.
 *
 * Runs on a host with a public address. Nodes dial out to it, so the laptop
 * behind NAT needs no inbound port and no firewall change; the phone talks to
 * the relay, which forwards into the tunnel. The relay holds no job state: if it
 * is restarted the laptops keep working and reconnect.
 */
async function runRelay(argv: string[]): Promise<number> {
  const program = new Command();
  program
    .name("luban relay")
    .description("Run the public relay that lets phones drive luban nodes over a dial-out tunnel")
    .version(VERSION)
    .option("--host <host>", "bind address (non-loopback requires --https)", "127.0.0.1")
    .option("--port <port>", "bind port", (value) => Number(value), 8788)
    .option("--accounts <path>", "required account database (defaults to <LUBAN_HOME>/relay-accounts.json)")
    .option("--public-url <url>", "public base URL, when it differs from host:port")
    .option("--https", "serve HTTPS for secure phone access and browser PWA installation")
    .option("--tls-key <path>", "PEM private key for --https (a LAN certificate is generated when omitted)")
    .option("--tls-cert <path>", "PEM certificate for --https, paired with --tls-key")
    .option("--tls-dir <path>", "directory to persist a generated LAN certificate so the phone trusts it once")
    .option("--smtp-email <address>", "mailbox used to send registration codes (or LUBAN_RELAY_SMTP_EMAIL)")
    .option("--smtp-password <password>", "SMTP app password (or LUBAN_RELAY_SMTP_PASSWORD; prefer the env file)")
    .option("--smtp-host <host>", "SMTP host (default smtp.163.com)")
    .option("--smtp-port <port>", "SMTP TLS port (default 465)", (value) => Number(value))
    .option("--check-mobile", "verify the mobile bundle and print its manifest SHA-256 without starting the relay")
    .addHelpText("after", "\nLUBAN_RELAY_MOBILE_SHA256 pins a trusted mobile build and locks the relay on mismatch.\nLUBAN_RELAY_ALERT_EMAIL optionally notifies one operator via configured SMTP.")
    .showHelpAfterError();
  program.parse(argv, { from: "user" });
  const options = program.opts<{
    host: string; port: number; accounts?: string; publicUrl?: string; checkMobile?: boolean;
    https?: boolean; tlsKey?: string; tlsCert?: string; tlsDir?: string;
    smtpEmail?: string; smtpPassword?: string; smtpHost?: string; smtpPort?: number;
  }>();
  const sha256 = process.env.LUBAN_RELAY_MOBILE_SHA256;
  if (options.checkMobile) {
    const [{ webRoot }, { loadMobileBundle }] = await Promise.all([
      import("./web/assets.js"), import("./web/relay-bundle.js"),
    ]);
    try {
      const { digest } = await loadMobileBundle(webRoot(), sha256);
      process.stdout.write(`${digest}\n`);
      return 0;
    } catch {
      process.stderr.write("手机资源校验失败，请检查构建产物和可信摘要。\n");
      return 2;
    }
  }
  if (options.accounts?.trim().toLowerCase() === "none") {
    process.stderr.write("中继必须使用账号登录；请移除 --accounts none，或指定原有账号库路径。\n");
    return 2;
  }
  process.stderr.write(`luban v${VERSION}\n`);
  const [{ LubanRelayServer }, { defaultAccountsPath }, { generateTlsMaterial, readTlsMaterial }, mailer, guard] = await Promise.all([
    import("./web/relay.js"), import("./web/accounts.js"), import("./web/tls.js"), import("./web/mailer.js"),
    import("./web/relay-guard.js"),
  ]);
  let tls: { key: string; cert: string; ca: string } | undefined;
  let caPath: string | undefined;
  if (options.https || options.tlsKey || options.tlsCert) {
    if (options.tlsKey && options.tlsCert) {
      tls = readTlsMaterial(options.tlsKey, options.tlsCert);
      caPath = options.tlsCert;
    } else {
      const material = generateTlsMaterial({ hosts: lanAddresses(options.host), dir: options.tlsDir });
      tls = material;
      caPath = `${options.tlsDir || join(tmpdir(), "luban-relay-tls")}/ca.pem`;
    }
  }
  const accountsPath = options.accounts?.trim()
    || defaultAccountsPath(process.env.LUBAN_HOME?.trim() || join(homedir(), ".luban"));
  const smtpEnv = mailer.smtpFromEnv();
  const smtp = options.smtpEmail || options.smtpPassword
    ? {
      host: options.smtpHost?.trim() || smtpEnv?.host || "smtp.163.com",
      port: options.smtpPort || smtpEnv?.port || 465,
      from: options.smtpEmail?.trim() || smtpEnv?.from || "",
      password: options.smtpPassword || smtpEnv?.password || "",
    }
    : smtpEnv;
  const email = smtp?.from && smtp.password
    ? { sendVerificationCode: (to: string, code: string) => mailer.sendVerificationEmail(smtp, to, code) }
    : undefined;
  const recipient = process.env.LUBAN_RELAY_ALERT_EMAIL?.trim();
  if (recipient !== undefined && (!mailer.validMailbox(recipient) || sha256 === undefined || !email
      || !smtp || !mailer.validMailbox(smtp.from))) {
    process.stderr.write("中继邮件告警需要有效的 LUBAN_RELAY_ALERT_EMAIL、LUBAN_RELAY_MOBILE_SHA256 和 SMTP 配置。\n");
    return 2;
  }
  const alert = recipient && smtp ? () => mailer.sendRelayAlert(smtp, recipient) : undefined;
  let relay: InstanceType<typeof LubanRelayServer> | undefined;
  try {
    relay = new LubanRelayServer({
      host: options.host,
      port: options.port,
      accountsPath,
      integrity: sha256 === undefined ? undefined : { sha256, alert },
      ...(email ? { email } : {}),
      publicUrl: options.publicUrl,
      tls,
      log: (message) => process.stderr.write(`relay: ${message}\n`),
    });
    const url = await relay.start();
    if (LOOPBACK.has(options.host) && !options.publicUrl) {
      process.stderr.write("warning: the relay is bound to loopback; a phone on another network cannot reach it\n");
    }
    process.stdout.write(`luban relay ${url}\n`);
    process.stdout.write(`账号登录 ${relay.publicBaseUrl()}/m/  （仅能访问本账号已绑定的电脑）\n`);
    process.stdout.write(`账户库 ${accountsPath}\n`);
    process.stdout.write(sha256 ? `手机资源 已固定可信摘要，每 30 秒复核${alert ? "，邮件告警已启用" : ""}\n`
      : "手机资源 未固定外部可信摘要（生产环境建议设置 LUBAN_RELAY_MOBILE_SHA256）\n");
    process.stdout.write(email
      ? "注册验证码 邮件发送已配置\n"
      : "注册验证码 未配置邮箱（设置 LUBAN_RELAY_SMTP_EMAIL / LUBAN_RELAY_SMTP_PASSWORD）\n");
    if (tls && caPath) {
      process.stdout.write(options.tlsKey && options.tlsCert
        ? "HTTPS：确保证书对手机访问的域名有效且受设备信任。\n"
        : `HTTPS：自签证书需受手机信任。把 ${caPath} 安装为手机 CA；电脑节点连接时使用 --relay-ca ${caPath}。\n`);
    }
    process.stdout.write(`绑定电脑 luban login relay ${relay.publicBaseUrl()}\n`);
    await waitForShutdown(relay.disabled);
    return relay.disabled.aborted ? guard.RELAY_DISABLED_EXIT : 0;
  } catch (error) {
    process.stderr.write(`relay startup failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof guard.RelayDisabledError ? guard.RELAY_DISABLED_EXIT : 2;
  } finally {
    await relay?.stop();
  }
}

async function promptLine(label: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(label)).trim();
  } finally {
    rl.close();
  }
}

/** Ask for a password without echoing it; the terminal still needs to be a TTY. */
async function promptHidden(label: string): Promise<string> {
  const input = process.stdin;
  const wasRaw = Boolean(input.isTTY && input.isRaw);
  // Readline echoes typed characters even when its own writer is muted, so turn
  // off terminal echo for the duration of the prompt.
  if (input.isTTY) input.setRawMode(true);
  // The promises wrapper hides the underlying interface, whose writer must be
  // muted; use the callback interface here so the override takes effect.
  const rl = createCallbackInterface({ input, output: process.stdout, terminal: true });
  const writer = rl as unknown as { _writeToOutput?: (text: string) => void };
  const original = writer._writeToOutput;
  writer._writeToOutput = () => {};
  process.stdout.write(label);
  try {
    return await new Promise<string>((resolve) => {
      let settled = false;
      const finish = (value: string) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      rl.once("SIGINT", () => finish(""));
      rl.once("close", () => finish(""));
      rl.question("", answer => finish(answer));
    });
  } finally {
    if (original) writer._writeToOutput = original;
    rl.close();
    if (input.isTTY && !wasRaw) input.setRawMode(false);
    process.stdout.write("\n");
  }
}

async function readStdinText(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) text += String(chunk);
  return text.trim();
}

/**
 * `luban login relay` — sign in with an account without opening the phone UI,
 * then save the device token where `luban` and `luban web` already look for it.
 * Passwords only come from a hidden prompt or stdin and are never written down.
 */
async function runRelayLogin(argv: string[]): Promise<number> {
  const program = new Command();
  program
    .name("luban login relay")
    .description("Sign in to a relay account and enroll this computer without a browser")
    .version(VERSION)
    .argument("[url]", "relay address, same as --relay")
    .option("--relay <url>", "relay URL (defaults to remote.relay_url in ~/.luban/config.json)")
    .option("--email <email>", "account email; prompted when omitted")
    .option("--password-stdin", "read the password from stdin instead of prompting")
    .option("--device-token <token>", "save an existing token (prefer --device-token-stdin to avoid shell history)")
    .option("--device-token-stdin", "read your own device token from a hidden prompt or stdin instead of signing in")
    .option("--yes", "authorize remote control by this account without prompting (required for non-interactive enrollment)")
    .option("--no-config", "only save the token; do not change ~/.luban/config.json")
    .showHelpAfterError();
  program.parse(argv, { from: "user" });
  const { loginRelayAccount, saveRelayDeviceToken } = await import("./web/relay-login.js");
  const positionalRelay = typeof program.args[0] === "string" ? program.args[0].trim() : "";
  const options = program.opts<{
    relay?: string; email?: string; passwordStdin?: boolean; deviceToken?: string; deviceTokenStdin?: boolean; yes?: boolean; config: boolean;
  }>();

  try {
    const home = process.env.LUBAN_HOME?.trim() || join(homedir(), ".luban");
    const remoteRaw = record(readGlobalConfig(home, true).remote);

    const configuredRelay = typeof remoteRaw.relay_url === "string" ? remoteRaw.relay_url : "";
    const relayInput = positionalRelay || options.relay?.trim() || configuredRelay.trim()
      || process.env.LUBAN_RELAY_PUBLIC_URL?.trim()
      || (process.stdin.isTTY ? await promptLine("中继地址（如 https://relay.example.com）: ") : "");
    if (!relayInput) throw new Error("缺少中继地址：luban login relay https://relay.example.com");
    const relayUrl = relayOrigin(relayInput);
    const fromToken = options.deviceToken !== undefined || options.deviceTokenStdin;
    if (fromToken && (options.email || options.passwordStdin || (options.deviceToken !== undefined && options.deviceTokenStdin))) {
      throw new Error("请只选择一种方式：账号登录、--device-token-stdin 或 --device-token");
    }
    process.stdout.write(`中继：${relayUrl}\n`);
    let email = options.email?.trim() || "";
    if (fromToken) {
      process.stdout.write("账号：设备令牌所属账号（本机无法核对）。仅使用自己生成的令牌。\n");
    } else {
      if (!email && process.stdin.isTTY) email = await promptLine("邮箱: ");
      if (!email) throw new Error("缺少邮箱：加 --email you@example.com");
      if (!/^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(email)) throw new Error("邮箱格式不正确，请重新运行");
      process.stdout.write(`账号：${email}\n`);
    }
    process.stdout.write(`${RELAY_PERMISSIONS.join("\n")}\n`);
    process.stdout.write(options.config ? `${RELAY_AUTOCONNECT}\n` : "只更新设备令牌文件，不修改自动连接设置。\n");
    if (!options.yes) {
      if (!process.stdin.isTTY) throw new Error("未授权：非交互绑定需明确加 --yes，允许该账号远程控制本机");
      if (!/^y(?:es)?$/iu.test(await promptLine("允许该账号远程控制本机？[y/N] "))) {
        process.stdout.write("已取消，未绑定。\n");
        return 1;
      }
    }
    const secret = options.deviceToken ?? (process.stdin.isTTY
      ? await promptHidden(`${fromToken ? "设备令牌" : "密码"}（输入不显示，回车确认）: `)
      : options.passwordStdin || options.deviceTokenStdin ? await readStdinText() : "");
    if (!secret) throw new Error(fromToken ? "缺少设备令牌" : "缺少密码：在终端运行，或使用 --password-stdin 从标准输入读取");
    const common = { home, relayUrl, writeConfig: options.config };
    const saved = fromToken
      ? await saveRelayDeviceToken({ ...common, token: secret })
      : await loginRelayAccount({ ...common, email, password: secret });
    if (saved.email) process.stdout.write(`已登录 ${saved.email}\n`);
    process.stdout.write(`设备令牌已保存到 ${saved.envPath}（权限 600）\n`);
    process.stdout.write(saved.wroteConfig
      ? `已写入 ${saved.configPath}：remote.enabled=true\n`
      : "未修改 config.json；需要手动加载该环境文件\n");
    if (saved.wroteConfig) process.stdout.write("重启 luban，在电脑终端运行 luban pair，在手机「设备」中配对。\n");
    return 0;
  } catch (error) {
    process.stderr.write(`login failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

/** Retain the old command as a pointer to account login, never a secret. */
async function runToken(argv: string[]): Promise<number> {
  const program = new Command();
  program.name("luban token")
    .description("Show the phone account login address (no credentials)")
    .version(VERSION)
    .option("--url <url>", "public relay URL")
    .showHelpAfterError();
  program.parse(argv, { from: "user" });
  const { loadConfig } = await import("./core/config.js");
  const url = program.opts<{ url?: string }>().url?.trim() || loadConfig().remote.relayUrl;
  try {
    process.stdout.write(`手机登录 ${relayOrigin(url)}/m/\n中继已停用共享令牌。请用 luban login relay 绑定本机，再用同一账号登录手机。\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  return 0;
}


/**
 * `luban mesh` — show what this node advertises and whether each contact
 * answers. LAN problems are usually either a route/firewall issue or something
 * else answering on the port, and this separates the two without starting a
 * node or touching the running one.
 */
async function runMeshCheck(argv: string[]): Promise<number> {
  const program = new Command();
  program
    .name("luban mesh")
    .description("Show LAN mesh addressing and probe every contact")
    .version(VERSION)
    .argument("[path]", "workspace directory", process.cwd())
    .option("-m, --model <provider/model>", "override the active model")
    .option("--mesh", "allow sending authenticated probes to configured contacts")
    .option("--timeout <seconds>", "per-contact probe timeout", (value) => Number(value), 5)
    .showHelpAfterError();
  program.parse(argv, { from: "user" });
  const workspace = (program.args[0] ?? process.cwd()) as string;
  const options = program.opts<{ model?: string; mesh?: boolean; timeout?: number }>();
  if (!await workspaceExists(workspace)) {
    process.stderr.write(`workspace does not exist: ${workspace}\n`);
    return 2;
  }
  const [{ loadConfig }, { MeshRuntime, announceHost, directedBroadcasts }] = await Promise.all([
    import("./core/config.js"), import("./core/mesh/runtime.js"),
  ]);
  const config = loadConfig({ workspace, model: options.model, mesh: options.mesh, seedDefaults: true });
  if (!config.mesh.enabled || !config.mesh.token.trim()) {
    process.stdout.write("mesh disabled: 未探测联系人。设置 LUBAN_MESH_TOKEN 后运行 luban mesh --mesh。\n");
    return config.mesh.enabled ? 2 : 0;
  }
  const mesh = new MeshRuntime(config);
  const write = (line: string) => process.stdout.write(`${line}\n`);

  write(`node        ${config.mesh.nodeName}`);
  write(`bind        tcp ${config.mesh.host}:${config.mesh.port}  udp ${config.mesh.host}:${config.mesh.udpPort}`);
  write(`advertised  ${announceHost(config.mesh.host)}:${config.mesh.port}   <- this is what peers connect to`);
  write(`broadcasts  ${["255.255.255.255", ...directedBroadcasts()].join(", ")}`);
  write(`token       ${config.mesh.token ? "set (both sides must match)" : "not set"}`);

  const contacts = config.mesh.contacts;
  if (!contacts.length) {
    write("");
    write("no contacts configured: discovery relies on UDP broadcast, which only reaches the same subnet.");
    write("add one with  /add-contact <name> <host> <port>  in the TUI, or under \"contacts\" in ~/.luban/config.json.");
    return 0;
  }

  const timeout = Math.max(1, Math.min(120, options.timeout ?? 5)) * 1000;
  write("");
  let failures = 0;
  for (const contact of contacts) {
    write(`${contact.name}  ${contact.host}:${contact.port}`);
    try {
      const reply = await mesh.rpc(contact.name, "ping", {}, timeout);
      write(`  ok      ${JSON.stringify(reply.payload ?? {}).slice(0, 120)}`);
    } catch (error) {
      failures += 1;
      write(`  FAILED  ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  write("");
  write(failures
    ? `${failures}/${contacts.length} contact(s) unreachable. A "connected but no reply" message means something accepted the connection but is not a luban node — check for a proxy/VPN intercepting that address; "could not be reached" means routing, firewall, or the peer is not running.`
    : `all ${contacts.length} contact(s) answered.`);
  return failures ? 1 : 0;
}

async function main(): Promise<number> {
  const program = new Command();
  program
    .name("luban")
    .description("Node.js coding agent with a Grok-style terminal and native LAN mesh")
    .version(VERSION)
    .argument("[path]", "workspace directory", process.cwd())
    .option("--create-workspace <path>", "create and open a new directory under an existing parent (never overwrite)")
    .option("--fleet <peer>", "limit this local terminal to one paired alias or temporary Fleet receiver id")
    .option("-r, --resume [session]", "resume latest or a session id")
    .option("-m, --model <provider/model>", "override the active model")
    .option("--backend <url>", "bridge to a running Python luban web node")
    .option("--mesh", "enable trusted LAN peers to run jobs and sync files (requires LUBAN_MESH_TOKEN)")
    .option("--no-mesh", "disable the native LAN collaboration node")
    .option("--mesh-name <name>", "override this mesh node name")
    .option("--mesh-port <port>", "override the mesh TCP port (0 chooses a free port)", (value) => Number(value))
    .option("--web-host <host>", "also run the native Web backend on this host", "127.0.0.1")
    .option("--web-port <port>", "also run the native Web backend (0 chooses a free port)", (value) => Number(value))
    .option("--token <token>", "access token required by the Web backend when it is exposed beyond localhost")
    .option("-y, --yes", "allow write, execute, and network tools without prompts")
    .option("--theme <name>", "terminal color scheme (run /theme in the TUI for the catalog)")
    .option("--thinking <mode>", "on | off | auto - native thinking control for this run (default: config)")
    .option("--planning <mode>", "off | auto | always - how much planning the prompt asks for (default: auto)")
    .option("-p, --prompt <text>", "run once without the TUI")
    .addHelpText("after", "\nCommands:\n  luban gui [path]    open the local chat interface in your browser\n  luban web [path]    native Web API + browser workspace + phone console (/m)\n  luban daemon        one always-on backend per machine (status/start/stop/logs)\n  luban relay         public relay so a phone can drive a node behind NAT\n  luban login relay   sign in to a relay account and enroll this computer\n  luban pair          show or rotate the local phone pairing key\n  luban fleet         send files and request a build on a paired computer\n  luban login codex   sign in to Codex through the official CLI\n  luban serve [path]  native mesh/worker daemon\n  luban report        export daily/weekly/monthly/yearly work across local sessions\n  luban history       search the SQLite mirror of saved sessions\n  luban memory        show or clear what a project remembers between runs\n  luban projects      list registered workspaces; --prune forgets scratch/missing ones\n  luban update        check for a newer luban, install it, or switch the startup check\n  luban acp [path]    Agent Client Protocol over stdio (editor integration)\n")
    .showHelpAfterError();
  program.parse();
  let workspace = program.args[0] ?? process.cwd();
  const options = program.opts<CliOptions>();
  if (options.createWorkspace !== undefined) {
    if (program.args.length || options.resume !== undefined) {
      process.stderr.write("--create-workspace cannot be combined with [path] or --resume\n");
      return 2;
    }
    try { workspace = await openWorkspace(process.cwd(), options.createWorkspace, true); }
    catch (error) {
      process.stderr.write(`无法创建工作区：${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  } else if (!await workspaceExists(workspace)) {
    process.stderr.write(`workspace does not exist: ${workspace}\n`);
    return 2;
  }
  // Unmount Ink and drain this workspace's servers before rebinding ports.
  // A new conversation never inherits the previous session or --yes grant.
  for (;;) {
    const result = await runWorkspace(workspace, options);
    if (!(result instanceof WorkspaceSwitch)) return result;
    workspace = result.workspace;
    // Keep an explicit destination restriction across workspace changes.
    // Temporary windows must be unlocked again, never widened to all grants.
    options.resume = options.yes = undefined;
  }
}

async function runWorkspace(workspace: string, options: CliOptions): Promise<number | WorkspaceSwitch> {
  if (options.fleet !== undefined && (options.prompt !== undefined || !process.stdin.isTTY || !process.stdout.isTTY)) {
    process.stderr.write("--fleet 仅支持本机交互终端。\n");
    return 2;
  }
  const [{ loadConfig }, { beginComputerAtStartup }, { applyTheme, resolveThemeId, themeIds }] = await Promise.all([
    import("./core/config.js"), import("./core/computer.js"), import("./ui/theme.js"),
  ]);
  const config = loadConfig({
    workspace,
    model: options.model,
    backendUrl: options.backend,
    allow: options.yes,
    mesh: options.mesh,
    meshName: options.meshName,
    meshPort: options.meshPort,
    theme: options.theme,
    thinking: options.thinking,
    planning: options.planning,
    seedDefaults: true,
  });
  runConfig = config;
  traceBoot("config");
  // Only an explicit session grant may start computer control.
  if (await beginComputerAtStartup(config.home, config.workspace, config.computerEnabled ?? false)) {
    process.stderr.write("电脑操控已开启：本次运行可以截屏、移动鼠标与键盘\n");
  }
  // One tiny heartbeat at startup is what turns "luban was installed" into a
  // countable installation even when no model call ever succeeds; it is
  // throttled by the same interval as token reports.
  scheduleUsageFlush(config.home, config.usageStats);
  // Painted before the first frame: the whole UI reads one mutable palette, so
  // setting it here means the TUI never flashes the default scheme.
  const appliedTheme = applyTheme(config.theme, config.themeColors);
  config.theme = appliedTheme.id;
  // Only a name the catalog cannot resolve is worth a warning; an alias such as
  // `--theme light` resolves to a real id and must stay silent.
  if (options.theme && !resolveThemeId(options.theme)) {
    process.stderr.write(`unknown theme: ${options.theme}; using ${appliedTheme.id} (${themeIds().join(", ")})\n`);
  }
  let fleet: import("./core/fleet-tools.js").TerminalFleet | undefined;
  if (options.fleet !== undefined) {
    try {
      if (!config.sandbox.allowNetwork) throw new Error("网络访问已禁用");
      fleet = await (await import("./core/fleet-command.js")).unlockFleet(config, options.fleet, promptHidden);
    } catch (error) {
      process.stderr.write(`fleet：${error instanceof Error ? error.message : "配对失败"}\n`);
      return 2;
    }
  }
  const piped = !process.stdin.isTTY && !options.prompt ? await readStdin() : "";
  const prompt = options.prompt || piped;
  let mesh: MeshRuntime | undefined;
  let web: LubanWebServer | undefined;
  let remoteWeb: LubanWebServer | undefined;
  let stopSharingQuestions: (() => void) | undefined;
  let remoteTunnel: TunnelClient | undefined;
  let mobileLink: string | undefined;
  let subscribeRelayLog: ((listener: (message: string) => void) => () => void) | undefined;
  // The TUI keeps its own broker: approvals requested by a browser tab are
  // answered there, while in-terminal jobs keep prompting in the TUI itself.
  const approvals = new ApprovalBroker();
  const questions = new QuestionBroker();
  try {
    if (config.mesh.enabled || options.webPort !== undefined || (config.remote.enabled && !prompt)) {
      const [{ MeshRuntime }, { configureRemoteJobs }] = await Promise.all([
        import("./core/mesh/runtime.js"), import("./core/mesh/agent-runner.js"),
      ]);
      const runtimeConfig = config.remote.enabled && !prompt
        ? { ...config, mesh: { ...config.mesh, nodeName: `${config.mesh.nodeName}-${process.pid}`, jobsDir: join(config.mesh.jobsDir, "instances", `tui-${process.pid}`) } }
        : config;
      const candidate = new MeshRuntime(runtimeConfig);
      const remoteJobOptions = {
        approve: (tool: ToolDefinition, args: Record<string, unknown>, jobId: string) => approvals.request(jobId, tool, args),
        askUser: (jobId: string, question: import("./core/question.js").UserQuestion, signal: AbortSignal) => questions.request(jobId, question, signal),
        isInteractive: (jobId: string) => Boolean(web?.isInteractiveJob(jobId) || remoteWeb?.isInteractiveJob(jobId)),
        modeFor: (jobId: string) => remoteWeb?.isInteractiveJob(jobId) ? remoteWeb.jobMode(jobId) : web?.jobMode(jobId) ?? "agent" as const,
        isPhoneJob: (jobId: string, workspace: string) => remoteWeb?.isPhoneJob(jobId, workspace) ?? false,
        personalPermissions: (jobId: string, workspace: string) => remoteWeb?.personalPermissions(jobId, workspace),
      };
      configureRemoteJobs(candidate, config, undefined, remoteJobOptions);
      try {
        const requestedName = config.mesh.nodeName;
        await candidate.start({ allowPortFallback: options.meshPort === undefined, backgroundRecovery: true });
        if (candidate.config.mesh.enabled && candidate.config.mesh.nodeName !== requestedName) {
          process.stderr.write(`mesh instance: ${candidate.config.mesh.nodeName} on port ${candidate.config.mesh.port}\n`);
        }
        mesh = candidate;
      } catch (error) {
        process.stderr.write(`warning: mesh unavailable (${error instanceof Error ? error.message : String(error)}); continuing without LAN collaboration\n`);
        process.stderr.write("Free the mesh ports in ~/.luban/config.json, or start with --no-mesh to skip the warning.\n");
        if ((config.remote.enabled && !prompt) || options.webPort !== undefined) {
          const offlineConfig = { ...runtimeConfig, mesh: { ...runtimeConfig.mesh, enabled: false } };
          const offlineRuntime = new MeshRuntime(offlineConfig);
          configureRemoteJobs(offlineRuntime, config, undefined, remoteJobOptions);
          await offlineRuntime.start({ backgroundRecovery: true });
          mesh = offlineRuntime;
        }
      }
    }
    if (options.webPort !== undefined) {
      if (mesh) {
        const { LubanWebServer } = await import("./web/server.js");
        const token = options.token?.trim() || process.env.LUBAN_WEB_TOKEN?.trim();
        web = new LubanWebServer(config, mesh, { host: options.webHost, port: options.webPort, approvals, questions, token });
        const url = await web.start();
        process.stderr.write(`web workspace: ${url}\n`);
      } else {
        process.stderr.write("warning: skipping web workspace because mesh is unavailable\n");
      }
    }
    if (config.remote.enabled && !prompt) {
      // Relay reconnects happen every few seconds while the link flaps. Ink
      // routes console writes through log.clear() + a full repaint, which on a
      // remote terminal shows as the whole screen flashing; hand them to the
      // TUI, which shows them in a single status row.
      const relayListeners = new Set<(message: string) => void>();
      const relayLog = (message: string): void => {
        if (relayListeners.size === 0) {
          process.stderr.write(`手机远控：${message}\n`);
          return;
        }
        for (const listener of relayListeners) listener(message);
      };
      subscribeRelayLog = (listener: (message: string) => void): (() => void) => {
        relayListeners.add(listener);
        return () => { relayListeners.delete(listener); };
      };
      const { relayUrl, deviceToken } = relayLaunchSettings(config, { remote: true })!;
      if (!relayUrl) {
        process.stderr.write("手机远控未启动：在 ~/.luban/config.json 的 remote.relay_url 中设置中继地址。\n");
      } else if (!deviceToken) {
        process.stderr.write(`手机远控未启动：缺少 ${config.remote.deviceTokenEnv}，请用 luban login relay 绑定本机。\n`);
      } else if (!mesh) {
        process.stderr.write("手机远控未启动：没有可用的本机 Web runtime。\n");
      } else {
        const [{ LubanWebServer }, { TunnelClient }] = await Promise.all([
          import("./web/server.js"), import("./web/tunnel.js"),
        ]);
        const normalizedRelayUrl = relayOrigin(relayUrl);
        const localToken = generateToken();
        remoteWeb = new LubanWebServer(config, mesh, {
          host: config.remote.host,
          port: config.remote.port,
          phone: true,
          approvals,
          questions,
          token: localToken,
        });
        await remoteWeb.start();
        const relayCa = config.remote.relayCa
          ? readFileSync(config.remote.relayCa, "utf8")
          : undefined;
        remoteTunnel = new TunnelClient({
          home: config.home,
          relayUrl: normalizedRelayUrl,
          deviceToken,
          deviceId: instanceDeviceId(config.home, config.workspace),
          status: () => readDeviceStatus(config, mesh),
          localHost: "127.0.0.1",
          localPort: remoteWeb.port,
          localToken: remoteWeb.pairedPhoneToken ?? localToken,
          name: relayNodeName(mesh.config.mesh.nodeName, config.workspace),
          version: VERSION,
          workspace: config.workspace,
          projects: mesh.projectMap(),
          relayCa,
          log: relayLog,
        });
        mobileLink = `${normalizedRelayUrl}/m/`;
        await remoteTunnel.start();
        process.stderr.write("手机远控已随当前 TUI 启动，输入 /token 查看此实例的登录链接。\n");
      }
    }
    const resume = typeof options.resume === "string" ? options.resume : options.resume ? "latest" : undefined;
    if (prompt) return await runHeadless(config, prompt, mesh, resume);
    traceBoot("mesh");
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      process.stderr.write("interactive mode requires a TTY; use --prompt for one-shot mode\n");
      return 2;
    }
    // Only the local interactive top-level runner can spend a saved grant.
    // Merely signing in never starts a receiver or authorizes a transfer.
    if (!fleet && config.remote.enabled && config.sandbox.allowNetwork) {
      try { fleet = await (await import("./web/fleet-pair.js")).terminalFleet(config); }
      catch { process.stderr.write("未能载入 Fleet 配对，请运行 luban fleet list 核对。\n"); }
    }
    // Keep exitOnCtrlC off: Ctrl+C copies even mid-run. Esc cancels the
    // current task, and Ctrl+D or /exit closes the interactive session.
    //
    // incrementalRendering must stay off. Ink's incremental renderer only keeps
    // its cursor bookkeeping straight in fullscreen mode (frame height >=
    // terminal rows), where it writes the frame without a trailing newline. Our
    // frame is deliberately one row short so Ink never takes the fullscreen
    // clear path (see the root Box in app.tsx), which means Ink appends '\n' and
    // leaves the cursor one row below the last line. The incremental diff then
    // assumes the cursor sits on the last line and rewrites every changed row one
    // row too low, so each keystroke stamps the composer onto a fresh line and
    // the box grows by a row per key. The standard renderer erases with
    // ansiEscapes.eraseLines(previousLineCount), whose count includes that
    // trailing newline, so it redraws in place. terminalOutput turns fixed-height
    // frame erases into row updates on all TTYs, without requiring DECSET 2026.
    // Ink initializes Yoga (WASM). Neither one-shot commands nor the desktop's
    // web, daemon and bot processes need the terminal renderer.
    const [{ default: React }, { render }, { App }, { terminalOutput }, { mascotOutput }] = await Promise.all([
      import("react"), import("ink"), import("./ui/app.js"), import("./ui/terminal-output.js"), import("./ui/mascot-background.js"),
    ]);
    // The relay server already publishes this broker (including phone jobs).
    if (!remoteWeb && (web || !process.env.LUBAN_NO_DAEMON)) {
      const { publishQuestions } = await import("./web/question-bridge.js");
      // A LAN listener can hand its jobs to the computer without sharing
      // them with other phone backends.
      const computerOnly = process.env.LUBAN_NO_DAEMON || (web && !LOOPBACK.has(web.host));
      stopSharingQuestions = publishQuestions(config.home, questions, computerOnly ? "computer" : "all");
    }
    traceBoot("render");
    const instance = render(React.createElement(App, { config, mesh, fleet, resume, mobileLink, subscribeRelayLog, questions, approvals }), { stdout: mascotOutput(terminalOutput(process.stdout)), exitOnCtrlC: false, incrementalRendering: false });
    // Start the phone's detached backend after handing the first frame to Ink.
    if (!process.env.LUBAN_NO_DAEMON) {
      void import("./web/daemon.js").then(({ ensureDaemon }) => ensureDaemon(config.home, { workspace: config.workspace, version: VERSION }))
        .catch(() => undefined);
    }
    const result = await instance.waitUntilExit();
    instance.cleanup();
    return result instanceof WorkspaceSwitch ? result : 0;
  } catch (error) {
    process.stderr.write(`startup failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.stderr.write("Use --no-mesh to run without LAN collaboration, or choose different ports.\n");
    return 2;
  } finally {
    stopSharingQuestions?.();
    remoteTunnel?.stop();
    await remoteWeb?.stop();
    await web?.stop();
    await mesh?.stop();
  }
}

async function runAcp(argv: string[]): Promise<number> {
  const program = new Command();
  program
    .name("luban acp")
    .description("Serve the Agent Client Protocol over stdio for editor integration")
    .version(VERSION)
    .argument("[path]", "workspace directory", process.cwd())
    .option("-m, --model <provider/model>", "override the active model")
    .option("-y, --yes", "allow write, execute, and network tools without prompts")
    .option("--planning <mode>", "off | auto | always - how much planning the prompt asks for (default: auto)")
    .option("--no-mesh", "disable the native LAN collaboration node")
    .showHelpAfterError();
  program.parse(argv, { from: "user" });
  const workspace = (program.args[0] ?? process.cwd()) as string;
  const options = program.opts<CliOptions>();
  if (!await workspaceExists(workspace)) {
    process.stderr.write(`workspace does not exist: ${workspace}\n`);
    return 2;
  }
  const [{ loadConfig }, { AcpServer }, { AgentRunner, initialMessages }] = await Promise.all([
    import("./core/config.js"), import("./core/acp.js"), import("./core/agent.js"),
  ]);
  const config = loadConfig({ workspace, model: options.model, allow: options.yes, mesh: false, seedDefaults: true });
  runConfig = config;
  const runners = new Map<string, { runner: AgentRunner; messages: ChatMessage[] }>();
  const server = new AcpServer(workspace, async (sessionId, sessionWorkspace, text, onChunk, signal) => {
    let state = runners.get(sessionId);
    if (!state) {
      const runner = new AgentRunner({ ...config, workspace: sessionWorkspace });
      state = { runner, messages: initialMessages(sessionWorkspace, config.model.name, config.planning, config.kev?.mode) };
      runners.set(sessionId, state);
    }
    state.messages.push({ role: "user", content: text });
    const result = await state.runner.run(state.messages, "agent", signal,
      (event) => { if (event.type === "delta") onChunk(event.text); },
      async () => config.permissionMode === "allow" ? "always" : "deny");
    state.messages = result.messages;
    if (!result.text.trim()) return "(no output)";
    return result.text;
  }, (line) => process.stdout.write(line));
  process.stderr.write(`luban acp workspace=${workspace} model=${config.model.id}\n`);
  let buffer = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) await server.handleLine(line);
      newline = buffer.indexOf("\n");
    }
  }
  for (const state of runners.values()) state.runner.close();
  return 0;
}

/**
 * Cold start is dominated by how much the process must read from disk, which is
 * far slower on Windows where every module open passes the antivirus filter.
 * `LUBAN_STARTUP_TRACE=1 luban` prints the phases so a slow machine can be
 * measured instead of guessed at.
 */
function traceBoot(label: string): void {
  if (!process.env.LUBAN_STARTUP_TRACE) return;
  process.stderr.write(`[startup] ${label.padEnd(7)} ${(process.uptime() * 1000).toFixed(0).padStart(5)}ms\n`);
}
// Reaching this line means the whole static import graph is already loaded.
traceBoot("modules");

// Installed before any subsystem starts: without it, one rejected background
// promise ends the process, and a long-lived mesh/web node then appears to peers
// as a port that keeps changing and refusing connections.
installProcessGuard({ label: "luban" });

// `luban … | head` closes the pipe while we are still writing. That is the
// reader's decision, not a crash: exit quietly instead of printing a stack.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
});

async function dispatch(): Promise<number> {
  const command = process.argv[2];
  const args = process.argv.slice(3);
  if (command === "login" && args[0] === "codex") {
    const [{ codexInvocation }, { savePreferredModel }] = await Promise.all([import("./core/codex-command.js"), import("./core/config.js")]);
    return new Promise<number>((resolve, reject) => {
      const child = spawn(...codexInvocation(["login"]), { stdio: "inherit" });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) return resolve(code ?? 1);
        savePreferredModel(process.env.LUBAN_HOME || join(homedir(), ".luban"), "codex/default")
          .then(() => {
            process.stdout.write("Codex login complete. Luban will use codex/default.\n");
            resolve(0);
          }, reject);
      });
    });
  }
  if (command === "login" && args[0] === "relay") return runRelayLogin(args.slice(1));
  switch (command) {
    case "daemon": return (await import("./core/daemon-command.js")).runDaemonCommand(args);
    case "bot": return (await import("./core/bot-command.js")).runBot(args);
    case "drive": return (await import("./core/drive-command.js")).runDrive(args);
    case "report": return (await import("./core/report-command.js")).runReport(args);
    case "gui": return runDaemon(args, true, true);
    case "web": return runDaemon(args, true);
    case "serve": return runDaemon(args, false);
    case "acp": return runAcp(args);
    case "mesh": return runMeshCheck(args);
    case "fleet": return (await import("./core/fleet-command.js")).runFleet(args, promptHidden);
    case "history": return (await import("./core/history-command.js")).runHistory(args);
    case "memory": return (await import("./core/memory-command.js")).runMemory(args);
    case "projects": return (await import("./core/projects-command.js")).runProjects(args);
    case "stats": return (await import("./core/stats-command.js")).runStats(args);
    case "update": return (await import("./core/update-command.js")).runUpdate(args);
    case "relay": return runRelay(args);
    case "pair": return (await import("./web/relay-pair.js")).runPair(args);
    case "mcp": return (await import("./core/mcp-command.js")).runMcp(args);
    case "token": return runToken(args);
    default: return main();
  }
}

/**
 * Upload whatever is still pending once the command is over.
 *
 * The interval exists to keep a *running* process quiet, not to strand the last
 * run's tokens: a TUI quit, a one-shot run or a daemon stop must leave the
 * ledger empty so the numbers on the dashboard match what actually happened.
 * Never throws, and bounded by `flushUsageStatsOnExit`, so it cannot delay exit.
 */
async function settleUsageOnExit(): Promise<void> {
  try {
    if (!runConfig && !["drive", "bot"].includes(process.argv[2] ?? "")) return;
    const config = runConfig ?? (await import("./core/config.js")).loadConfig({ workspace: process.cwd() });
    await flushUsageStatsOnExit({ home: config.home, settings: config.usageStats });
  } catch {
    // Statistics are accounting, not functionality: an exit must not fail here.
  }
}

dispatch().then(async (code) => {
  await settleUsageOnExit();
  process.exitCode = code;
}).catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  process.exitCode = 1;
});
