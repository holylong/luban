import { createHash } from "node:crypto";
import { CODEX_DESTINATION as CODEX_BACKEND_BASE } from "./service-defaults.js";
import type { ChatMessage, LubanConfig } from "./types.js";
import type { CompletionResult, DeltaHandler, ModelRequestOptions, NoticeHandler } from "./openai.js";
import { CodexClient } from "./codex.js";
import { CodexRuntimeHistory, ResponsesClient, type CodexTurnState } from "./responses.js";
import { interactionCompletion } from "./interaction-log.js";
import { codexAuthExpired, readCodexAuth, refreshCodexAuth, type CodexAuth } from "./codex-auth.js";

/**
 * Codex CLI's own ChatGPT backend. Calling it directly avoids the CLI's base
 * instructions and tool schemas (~15k input tokens) and the extra process hop,
 * while still spending the ChatGPT subscription instead of an API key.
 */
export { CODEX_BACKEND_BASE };
const ORIGINATOR = "codex_cli_rs";
// The backend rejects sessions whose originator/UA do not look like the CLI.
const USER_AGENT = "codex_cli_rs/0.164.0";

export interface CompletionClient {
  complete(
    messages: ChatMessage[],
    tools: Array<Record<string, unknown>>,
    signal: AbortSignal,
    onDelta?: DeltaHandler,
    onNotice?: NoticeHandler,
    options?: ModelRequestOptions,
  ): Promise<CompletionResult>;
}

/** Direct backend by default, including legacy auto; CLI requires explicit opt-in. */
export type CodexTransport = "native" | "cli";

export function codexTransport(configured?: string): CodexTransport {
  const raw = String(configured ?? process.env.LUBAN_CODEX_MODE ?? "").trim().toLowerCase();
  return raw === "cli" ? "cli" : "native";
}

export interface CodexBackendDeps {
  loadAuth?: () => Promise<CodexAuth | undefined>;
  refresh?: (auth: CodexAuth) => Promise<CodexAuth | undefined>;
  /** The official CLI, used only when explicitly selected. */
  fallback?: CompletionClient;
  mode?: string;
}

function unauthorized(error: unknown): boolean {
  return error instanceof Error && /model HTTP 401\b/.test(error.message);
}

export class CodexBackendClient implements CompletionClient {
  private readonly fallback: CompletionClient;
  private readonly loadAuth: () => Promise<CodexAuth | undefined>;
  private readonly refresh: (auth: CodexAuth) => Promise<CodexAuth | undefined>;
  private auth: CodexAuth | undefined;
  private loaded = false;
  private runtimeHistory?: { scope: string; conversation: string; history: CodexRuntimeHistory };
  private turnState?: { scope: string; conversation: string; turn: string; state: CodexTurnState };

  constructor(private readonly config: LubanConfig, private readonly deps: CodexBackendDeps = {}) {
    this.fallback = deps.fallback ?? new CodexClient(config);
    this.loadAuth = deps.loadAuth ?? (() => readCodexAuth());
    this.refresh = deps.refresh ?? ((auth) => refreshCodexAuth(auth));
  }

  async complete(
    messages: ChatMessage[],
    tools: Array<Record<string, unknown>>,
    signal: AbortSignal,
    onDelta?: DeltaHandler,
    onNotice?: NoticeHandler,
    options?: ModelRequestOptions,
  ): Promise<CompletionResult> {
    const mode = codexTransport(this.deps.mode ?? this.config.codexMode);
    if (mode === "cli") return this.fallback.complete(messages, tools, signal, onDelta, onNotice, options);
    return this.native(messages, tools, signal, onDelta, onNotice, options);
  }

  private async native(
    messages: ChatMessage[],
    tools: Array<Record<string, unknown>>,
    signal: AbortSignal,
    onDelta: DeltaHandler | undefined,
    onNotice: NoticeHandler | undefined,
    options: ModelRequestOptions | undefined,
  ): Promise<CompletionResult> {
    let auth = await this.currentAuth();
    if (!auth) throw new Error("没有找到 ChatGPT 登录（~/.codex/auth.json）；请先运行 codex login");
    if (codexAuthExpired(auth) && auth.refreshToken) {
      const refreshed = await this.refresh(auth);
      if (refreshed) { auth = refreshed; this.auth = refreshed; }
    }
    const request = { maxRetries: 0, ...options };
    const complete = (credentials: CodexAuth, attempt: number) => interactionCompletion(
      this.config, "codex-backend", attempt, { messages, tools },
      () => {
        const scope = this.promptCacheKey(credentials);
        const conversation = options?.conversationId;
        if (conversation && (this.runtimeHistory?.scope !== scope || this.runtimeHistory.conversation !== conversation)) {
          this.runtimeHistory = { scope, conversation, history: new CodexRuntimeHistory() };
        }
        const turn = credentials.accountId && options?.codexTurnId;
        if (turn && conversation && (this.turnState?.scope !== scope || this.turnState.conversation !== conversation || this.turnState.turn !== turn)) {
          this.turnState = { scope, conversation, turn, state: {} };
        }
        return new ResponsesClient(this.nativeConfig(credentials, conversation), scope, credentials.accountId ? scope : undefined,
          conversation ? this.runtimeHistory?.history : undefined,
          turn && conversation ? this.turnState?.state : undefined)
          .complete(messages, tools, signal, onDelta, onNotice, request);
      },
      [credentials.accessToken, credentials.refreshToken ?? "", credentials.accountId ?? ""]);
    try {
      return await complete(auth, 0);
    } catch (error) {
      if (!unauthorized(error) || signal.aborted) throw error;
      const refreshed = await this.refresh(auth);
      if (!refreshed) throw error;
      this.auth = refreshed;
      onNotice?.("ChatGPT 登录已刷新，正在重试");
      return complete(refreshed, 1);
    }
  }

  private promptCacheKey(auth: CodexAuth): string {
    // These are stateless Responses requests. Keep the routing scope stable
    // across local sessions without reusing another project's cache key.
    const scope = [auth.accountId ?? "", this.config.home, this.config.workspace, this.config.model.model];
    return `luban-${createHash("sha256").update(JSON.stringify(scope)).digest("hex").slice(0, 32)}`;
  }

  private async currentAuth(): Promise<CodexAuth | undefined> {
    if (!this.loaded || (this.auth && codexAuthExpired(this.auth))) {
      this.auth = await this.loadAuth();
      this.loaded = true;
    }
    return this.auth;
  }

  /** One Responses request shaped for the ChatGPT backend, with luban's own tools. */
  nativeConfig(auth: CodexAuth, conversation?: string): LubanConfig {
    const model = this.config.model;
    const scope = this.promptCacheKey(auth);
    const session = conversation
      ? `luban-${createHash("sha256").update(JSON.stringify([scope, conversation])).digest("hex").slice(0, 32)}`
      : scope;
    return {
      ...this.config,
      // The logical boundary owns logging; avoid duplicate HTTP capture.
      interactionLog: { enabled: false },
      model: {
        ...model,
        api: "responses",
        baseUrl: CODEX_BACKEND_BASE,
        apiKey: auth.accessToken,
        headers: {
          originator: ORIGINATOR,
          "OpenAI-Beta": "responses=experimental",
          "user-agent": USER_AGENT,
          "session-id": session,
          session_id: session,
          ...(auth.accountId ? { "chatgpt-account-id": auth.accountId } : {}),
        },
        // Reasoning models behind this endpoint reject an explicit temperature.
        capabilities: { ...model.capabilities, responses: true, temperature: false },
      },
    };
  }
}
