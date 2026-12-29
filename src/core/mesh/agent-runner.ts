import { basename } from "node:path";
import { AgentRunner, CHAT_PROMPT, initialMessages, type AgentRunnerOptions } from "../agent.js";
import { GOAL_COMMAND } from "../goal.js";
import { AgentInbox } from "../inbox.js";
import type { AskUser } from "../question.js";
import { SessionStore } from "../session-store.js";
import { sharedHistory } from "../session-history.js";
import { liveSessions } from "../live-session.js";
import { summarizeToolArgs } from "../tools.js";
import type { AgentEvent, LubanConfig, SessionRecord, ToolDefinition, WebJobMode } from "../types.js";
import type { JobStreamEvent, MeshRuntime } from "./runtime.js";

/** Translate a raw agent event into the transport shape used by every remote UI. */
export function toJobStreamEvent(event: AgentEvent): JobStreamEvent | null {
  switch (event.type) {
    case "status": return { kind: "status", text: event.text, ...(event.progress ? { progress: true } : {}) };
    case "model-call": return { kind: "model-call", index: event.index };
    case "delta": return { kind: "delta", text: event.text };
    case "thinking-delta": return { kind: "thinking", text: event.text };
    case "thought": return { kind: "thinking", text: event.text };
    case "tool-start": return {
      kind: "tool-start", callId: event.id, name: event.name, args: event.args,
      summary: summarizeToolArgs(event.name, event.args),
    };
    case "tool-end": return {
      kind: "tool-end", callId: event.id, name: event.name, ok: event.ok,
      elapsedMs: event.elapsedMs, preview: event.preview,
      ...(event.editPreview ? { editPreview: event.editPreview } : {}),
    };
    case "usage": return { kind: "usage", input: event.input, output: event.output, ...(event.cached !== undefined ? { cached: event.cached } : {}) };
    case "input": return { kind: "input", id: event.id, text: event.text, ...(event.imageNames ? { imageNames: event.imageNames } : {}) };
    case "error": return { kind: "error", text: event.text };
    default: return null;
  }
}

export interface RemoteJobOptions {
  /** Resolve interactive approval for a web-driven job. Omitting it keeps always-allow. */
  approve?: (tool: ToolDefinition, args: Record<string, unknown>, jobId: string) => Promise<"once" | "tool" | "always" | "deny">;
  askUser?: (jobId: string, question: Parameters<AskUser>[0], signal: AbortSignal) => Promise<string>;
  /**
   * Whether a live client is waiting to answer prompts for this job. When it
   * returns false the job runs unattended and never blocks on approval.
   */
  isInteractive?: (jobId: string) => boolean;
  /** Permission mode requested by the client that submitted the job. */
  modeFor?: (jobId: string) => WebJobMode;
}

/**
 * Give a job-backed session a topic title once there is an exchange worth naming.
 *
 * Sessions are created with the first user line as a placeholder, which reads
 * badly on the desktop session list ("继续", a pasted stack trace). The model
 * writes the real name; this runs on its own runner and never delays the job or
 * reuses the runner that is about to be closed. A provider that cannot answer
 * leaves the improved placeholder in place — the next job tries again.
 */
function nameSession(session: SessionRecord, settings: LubanConfig, store: SessionStore,
  createRunner: (settings: LubanConfig) => AgentRunner, onLog: (level: "info", message: string) => void): void {
  if (session.titleSource === "model") return;
  let namer: AgentRunner;
  try { namer = createRunner(settings); } catch { return; }
  void namer.suggestTitle(session.messages)
    .then(async (suggestion) => {
      if (!suggestion?.title) return;
      // Re-read before writing: another job may have appended to the session
      // while the naming call was in flight.
      const fresh = await store.load(session.id, settings.project, settings.workspace);
      if (!fresh || fresh.titleSource === "model") return;
      fresh.title = suggestion.title;
      fresh.titleSource = "model";
      await store.save(fresh);
      onLog("info", `会话主题：${suggestion.title}`);
    })
    .catch(() => undefined)
    .finally(() => namer.close());
}

/** Persist remote turns independently of public job logs and result summaries. */
export function configureRemoteJobs(mesh: MeshRuntime, config: LubanConfig,
  createRunner = (settings: LubanConfig, options?: AgentRunnerOptions) => new AgentRunner(settings, undefined, mesh, 0, options),
  options: RemoteJobOptions = {}): void {
  mesh.setJobRunner(async (job, signal, onLog, onEvent) => {
    const settings: LubanConfig = { ...config, workspace: job.workspace,
      project: job.project_id || basename(job.workspace) };
    const requested = job.mode ?? options.modeFor?.(job.id) ?? "edits";
    const chat = requested === "chat";
    const store = new SessionStore(config.home, sharedHistory(config.history, config.home));
    let session = job.session_id ? await store.load(job.session_id, settings.project, settings.workspace) : undefined;
    const instruction = { role: "user" as const, content: job.instruction, ...(job.images?.length ? { images: job.images } : {}) };
    if ((job.resume_count || 0) > 0 && !session) throw new Error("Cannot resume: saved task history is missing; inspect the workspace before starting a new task.");
    if (job.continues_session && job.session_id && !session) throw new Error("Cannot continue: the saved conversation is missing; open it from the session list first.");
    if (job.continues_session && session && !job.resume_count) {
      // A continuation job carries the next user turn; the resumed job (same id)
      // already has its instruction in the transcript and must not duplicate it.
      session.messages.push(instruction);
    }
    const isNew = !session;
    if (!session) {
      const startup = chat ? [{ role: "system" as const, content: CHAT_PROMPT }]
        : initialMessages(settings.workspace, settings.model.name, settings.planning, settings.kev?.mode, settings.sandbox?.allowOutsideWorkspace === true);
      session = store.create(settings.project, settings.workspace, "agent", settings.model.id, [...startup, instruction]);
    }
    session.webMode = requested;
    session.preset = chat ? undefined : job.preset;
    if (job.resume_count) {
      const marker = `resume-${job.resume_count}`;
      if (!session.messages.some(message => message.role === "user" && message.name === marker)) {
        const content = GOAL_COMMAND.test(job.instruction) ? "/goal"
          : "继续完成原任务。根据已保存的工具结果接着执行，先检查不确定的状态，不要重复已完成的操作。";
        session.messages.push({ role: "user", name: marker, content });
      }
    }
    // Commit this round once, before publishing its id or opening the live
    // window. Readers use updatedAt to distinguish a saved turn from a live one.
    await store.save(session);
    if (isNew) await mesh.store.update(job.id, { session_id: session.id });
    // Options are static for a runtime, but interactivity is per job: in the
    // daemon the CLI answers `approve` for every job yet only registers a job
    // as interactive when a browser asked for it. `approve` is only consulted
    // for tools that are not auto-allowed, so a job nobody is watching must
    // keep the historical always-allow behaviour instead of blocking forever.
    const interactive = Boolean(options.isInteractive?.(job.id)) && Boolean(options.approve);
    // An interactive job starts in `edits` so file writes flow and only shell
    // or network tools prompt the browser. An explicit "agent" mode asks before
    // every write. "read" selects ASK, whose read-only rule the runtime itself
    // enforces regardless of what the approval handler answers.
    const runnerConfig: LubanConfig = requested === "read"
      ? { ...settings, permissionMode: "ask", permissions: { ...(config.permissions ?? { allow: [], deny: [] }), allow: [] } }
      : { ...settings, permissionMode: interactive && requested === "agent" ? "ask" : settings.permissionMode };
    const profile: AgentRunnerOptions | undefined = chat ? { toolset: "chat" } : job.preset ? { preset: job.preset } : undefined;
    const runner = createRunner(runnerConfig, profile);
    // A browser or phone watching this job may type a follow-up while the agent
    // is still working. The inbox is what turns that into a supplementary
    // instruction at the next step boundary - the same mechanism the terminal
    // uses - instead of a new task the user has to wait an entire run for.
    const inbox = new AgentInbox(session, () => store.save(session));
    mesh.registerJobInput(job.id, (text, delivery, images) => inbox.enqueue(text, delivery, images));
    try { liveSessions.start(config.home, session, job.id); }
    catch (error) { mesh.clearJobInput(job.id); runner.close(); throw error; }
    try {
      const result = await runner.run(session.messages, requested === "read" ? "ask" : "agent", signal, event => {
        if (event.type === "model-call" || event.type === "input") liveSessions.checkpoint(config.home, session);
        // Progress labels belong to the live indicator, not the bounded job log
        // or the event stream's history: once per step they displaced the
        // tool/error lines the log exists to keep.
        if (event.type === "status" && !event.progress) onLog("info", event.text);
        if (event.type === "tool-start") onLog("tool", `${event.name}: ${JSON.stringify(event.args).slice(0, 600)}`);
        if (event.type === "tool-end") onLog(event.ok ? "tool" : "error", `${event.name} ${event.ok ? "done" : "failed"}`);
        if (event.type === "error") onLog("error", event.text);
        const structured = toJobStreamEvent(event);
        if (structured) {
          // The checkpoint above already wrote an accepted follow-up line into
          // the transcript this snapshot exposes; appending the same text as an
          // event too printed it twice on the phone.
          if (structured.kind !== "input") liveSessions.append(config.home, session.project, session.id, structured);
          onEvent?.(structured);
        }
      }, async (tool, args) => {
        if (!options.approve) return "always";
        return options.approve(tool, args, job.id);
      }, () => store.save(session), inbox,
      interactive && options.askUser ? (question, questionSignal) => options.askUser!(job.id, question, questionSignal) : undefined);
      session.performance = result.metrics;
      await store.save(session);
      nameSession(session, settings, store, cfg => createRunner(cfg, profile), onLog);
      return { ok: result.ok, text: result.text, stopReason: result.stopReason };
    } finally {
      mesh.clearJobInput(job.id);
      try { await store.save(session); }
      finally { liveSessions.finish(config.home, session); runner.close(); }
    }
  });
}
