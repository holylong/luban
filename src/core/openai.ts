import type { ChatMessage, LubanConfig, ToolCall } from "./types.js";
import { resolveImageParts } from "./vision.js";
import { interactionFetch } from "./interaction-log.js";
import { parseModelEvent, sseData, validateCompletion, type CompletionCheck } from "./sse.js";
import { recoverTextToolCalls } from "./tool-call-text.js";
import { describeModelError, isFreeQuotaError } from "./model-errors.js";
import { modelThinkingFields } from "./model-controls.js";
import { randomUUID } from "node:crypto";
import { goRequestHeaders, modelRetryDelay, recoverableGoStreamError } from "./opencode-go.js";
import { splitPrompt } from "./wire.js";

/**
 * Ceiling for one response's output. It matches ABSOLUTE_MAX_OUTPUT_TOKENS so a
 * model that can answer with a long file is not cut short by the client; the
 * provider still decides, and a rejection is halved automatically below.
 */
export const MAX_OUTPUT_TOKENS = 128_000;

/**
 * Hard ceiling this client is willing to send. Providers enforce different
 * limits, but every supported one accepts 128K; above that a request is
 * rejected outright instead of merely costing more, so it stays fixed.
 */
export const ABSOLUTE_MAX_OUTPUT_TOKENS = 128_000;

/**
 * Ceiling for one response on this model: the client ceiling, lowered to the
 * provider limit when the config declares one (`capabilities.max_output_tokens`).
 */
export function modelOutputCeiling(config: LubanConfig): number {
  const declared = config.model.capabilities?.maxOutputTokens;
  const preferred = declared && declared > 0 ? Math.floor(declared) : ABSOLUTE_MAX_OUTPUT_TOKENS;
  // Providers that rejected a budget in this process taught us their real
  // limit; honoring it means the next turn does not pay for the same rejection.
  const learned = learnedOutputCeilings.get(modelKey(config));
  return Math.min(ABSOLUTE_MAX_OUTPUT_TOKENS, preferred, learned ?? ABSOLUTE_MAX_OUTPUT_TOKENS);
}

/** Biggest budget each model has accepted since this process started. */
const learnedOutputCeilings = new Map<string, number>();

function modelKey(config: LubanConfig): string {
  return `${config.model.provider ?? ""}/${config.model.model ?? config.model.id ?? ""}`.toLowerCase();
}

/** Record a provider-accepted budget so later turns start under it. */
export function noteOutputCeiling(config: LubanConfig, tokens: number): void {
  const value = Math.floor(tokens);
  if (!Number.isFinite(value) || value <= 0) return;
  learnedOutputCeilings.set(modelKey(config), value);
}

/** Forget learned limits (tests and model switches within one process). */
export function resetOutputCeilings(): void {
  learnedOutputCeilings.clear();
}

export interface CompletionResult {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  /** Cached input and reasoning output are subsets, not additional tokens. */
  usage: { input: number; output: number; cached?: number; reasoning?: number };
  /**
   * The provider stopped at its output budget. The prose is kept so the run can
   * continue from it; the tool calls are never kept, because a response that ran
   * out of room may have been cut mid-call.
   */
  truncated?: boolean;
  /**
   * The stream stopped without a finish reason — the connection dropped or the
   * provider went silent mid-answer. The partial text is real output, so the
   * runner keeps it and asks the model to continue instead of failing the run.
   */
  streamEnded?: boolean;
}

/** Apply a validation verdict to one completion. */
function usageTokens(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

/**
 * Read one provider's usage object into luban's shape. Prompt caching is
 * reported under four different names across OpenAI, DeepSeek, Responses and
 * Anthropic dialects, so accept them all instead of losing the hit count.
 */
export function usageDetails(usage: Record<string, unknown> | undefined): { input: number; output: number; cached?: number; reasoning?: number } {
  const source = usage && typeof usage === "object" ? usage : {};
  const details = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};
  const prompt = details(source.prompt_tokens_details ?? source.input_tokens_details);
  const completion = details(source.completion_tokens_details ?? source.output_tokens_details);
  const cacheValue = prompt.cached_tokens ?? source.prompt_cache_hit_tokens ?? source.cache_read_input_tokens ?? source.cached_tokens;
  const cached = usageTokens(cacheValue);
  const reasoning = usageTokens(completion.reasoning_tokens ?? source.reasoning_tokens);
  return {
    input: usageTokens(source.prompt_tokens ?? source.input_tokens),
    output: usageTokens(source.completion_tokens ?? source.output_tokens),
    ...(typeof cacheValue === "number" || cached > 0 ? { cached } : {}),
    ...(reasoning > 0 ? { reasoning } : {}),
  };
}

export function finalizeCompletion(
  check: CompletionCheck,
  content: string,
  reasoning: string,
  toolCalls: ToolCall[],
  usage: { input: number; output: number },
): CompletionResult {
  return check.truncated
    ? { content, reasoning, toolCalls: [], usage, truncated: true }
    : { content, reasoning, toolCalls, usage };
}

export type DeltaKind = "content" | "reasoning";
export type DeltaHandler = (text: string, kind: DeltaKind) => void;
/**
 * Progress for things that happen *between* model output: a retry after a
 * failure, or a stream that went quiet long enough to be aborted. Without this
 * a stalled provider looks identical to a working one — the UI just shows a
 * spinner — which is precisely the state that reads as "hung".
 */
export type NoticeHandler = (text: string) => void;

/** Per-request speed controls. The configured thinking budget remains available to other tasks. */
export interface ModelRequestOptions {
  /** Stable conversation identity for stateful CLI backends; auxiliary calls omit it. */
  conversationId?: string;
  /** Identifies a single Codex turn, including its tool rounds and retries. */
  codexTurnId?: string;
  enableThinking?: boolean;
  reasoningEffort?: LubanConfig["model"]["reasoningEffort"];
  maxTokens?: number;
  timeoutMs?: number;
  thinkingTimeoutMs?: number;
  maxRetries?: number;
}

function endpoint(baseUrl: string): string {
  const value = baseUrl.replace(/\/$/, "");
  if (value.endsWith("/chat/completions")) return value;
  if (!value) return "https://api.openai.com/v1/chat/completions";
  return `${value}/chat/completions`;
}

/** The `index` a fragment declares, or undefined when the provider omits it. */
function declaredIndex(fragment: Record<string, unknown>): number | undefined {
  const raw = fragment.index;
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** The `name` a fragment carries, if it carries one that can still change the call. */
function fragmentName(fragment: Record<string, unknown>): string {
  const fn = fragment.function && typeof fragment.function === "object" ? fragment.function as Record<string, unknown> : {};
  return typeof fn.name === "string" ? fn.name : "";
}

/**
 * Merge one streamed `tool_calls` fragment into its call slot.
 *
 * Some OpenAI-compatible gateways omit `index` and only label fragments by
 * `id`; a fragment with neither continues the call that is still streaming.
 * Treating every fragment as index 0 merged parallel calls into one, so two
 * names arrived concatenated ("record_verificationupdate_plan") and the agent
 * answered "TOOL ERROR: unknown tool". A provider that always reports index 0
 * is repaired the same way: a different id opens the next call instead of
 * corrupting the first, and without ids the advertised tool names decide
 * whether a second name is another call or the rest of a split one.
 */
function mergeToolCall(slots: Map<number, ToolCall>, fragment: Record<string, unknown>, known: Set<string>): void {
  const id = typeof fragment.id === "string" ? fragment.id : "";
  const declared = declaredIndex(fragment);
  const name = fragmentName(fragment);
  const last = slots.size ? Math.max(...slots.keys()) : -1;
  const open = last >= 0 ? slots.get(last) : undefined;
  const byId = id ? [...slots].find(([, slot]) => slot.id === id)?.[0] : undefined;
  let key: number;
  if (declared !== undefined) {
    const held = slots.get(declared);
    // A repeated index carrying a different id can only be a second call.
    key = byId ?? (held?.id && id && held.id !== id ? last + 1 : declared);
  } else if (byId !== undefined) {
    key = byId;
  } else if (!id && open && name && name !== open.function.name && open.function.name) {
    // No index and no id: a name that completes the open one is a fragment of
    // it, anything else starts the next call.
    key = known.has(`${open.function.name}${name}`) || !known.has(open.function.name) ? last : last + 1;
  } else {
    // No index: a fresh id opens a call, an id-less fragment continues the open one.
    key = id || last < 0 ? last + 1 : last;
  }
  const current = slots.get(key) ?? {
    id: "",
    type: "function" as const,
    function: { name: "", arguments: "" },
  };
  if (id) current.id = id;
  const fn = fragment.function && typeof fragment.function === "object" ? fragment.function as Record<string, unknown> : {};
  // Gateways sometimes repeat the complete name on every chunk; appending it
  // again would make the name undispatchable.
  if (typeof fn.name === "string" && fn.name && fn.name !== current.function.name) current.function.name += fn.name;
  if (typeof fn.arguments === "string") current.function.arguments += fn.arguments;
  slots.set(key, current);
}

/** The advertised tool names, which is how a name fragment is recognised as a
 * fragment rather than the start of a second call. */
function toolNames(tools: Array<Record<string, unknown>>): Set<string> {
  const names = new Set<string>();
  for (const tool of tools) {
    const fn = tool.function && typeof tool.function === "object" ? tool.function as Record<string, unknown> : {};
    if (typeof fn.name === "string" && fn.name) names.add(fn.name);
  }
  return names;
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status === 529 || status >= 500;
}

/** Gateways often report overload as HTTP 400 with a retryable phrase in the body. */
function retryableBody(status: number, body: string): boolean {
  // An exhausted free allowance arrives as 429, but it is a quota decision:
  // retrying spends the budget without changing the answer.
  if (isFreeQuotaError(body)) return false;
  if (retryableStatus(status)) return true;
  if (status !== 400 && status !== 403 && status !== 413) return false;
  return /overloaded|rate[ -]?limit|try again|temporarily unavailable|service unavailable/i.test(body);
}

/** Merge internal system records at the transport boundary for strict
 * OpenAI-compatible chat templates that require one leading system message.
 * Image attachments become native vision parts; bytes are read from the
 * workspace at send time so saved sessions stay small. */
export async function openAiWireMessages(messages: ChatMessage[], workspace = "", model?: LubanConfig["model"], home?: string): Promise<Array<Record<string, unknown>>> {
  const requireReasoning = /deepseek/iu.test(`${model?.id ?? ""} ${model?.model ?? ""} ${model?.provider ?? ""} ${model?.baseUrl ?? ""}`);
  const { head: system, conversation: transcript, runtime } = splitPrompt(messages);
  const conversation: Array<Record<string, unknown>> = [];
  for (const message of transcript) {
    const { editPreview: _localPreview, images: _localImages, reasoning_content, ...fields } = message;
    const rest = {
      ...fields,
      ...(message.role === "assistant" && (reasoning_content !== undefined || requireReasoning)
        ? { reasoning_content: reasoning_content ?? "" } : {}),
    };
    if (!message.images?.length || message.role === "tool") {
      conversation.push({ ...rest });
      continue;
    }
    const parts: Array<Record<string, unknown>> = [];
    if (message.content?.trim()) parts.push({ type: "text", text: message.content });
    for (const image of await resolveImageParts(workspace, message.images, home)) {
      parts.push({ type: "image_url", image_url: { url: `data:${image.mime};base64,${image.base64}` } });
    }
    conversation.push({ ...rest, content: parts.length ? parts : (message.content ?? "") });
  }
  // Volatile records (plan state, recorded checks) go last: a change there costs
  // the tail, not the cached prefix. They stay `user` role so strict chat
  // templates still see exactly one leading system message.
  for (const record of runtime) conversation.push({ role: "user", content: record });
  return system ? [{ role: "system", content: system }, ...conversation] : conversation;
}

async function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw signal.reason ?? new Error("aborted");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal.removeEventListener("abort", aborted);
      resolve();
    }
    function aborted() {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("aborted"));
    }
    signal.addEventListener("abort", aborted, { once: true });
  });
}

export class OpenAiClient {
  private readonly sessionId = randomUUID();
  constructor(private readonly config: LubanConfig) {}

  async complete(
    messages: ChatMessage[],
    tools: Array<Record<string, unknown>>,
    signal: AbortSignal,
    onDelta?: DeltaHandler,
    onNotice?: NoticeHandler,
    options?: ModelRequestOptions,
  ): Promise<CompletionResult> {
    const ceiling = modelOutputCeiling(this.config);
    // A provider may still reject a budget its /models never advertised; the
    // request shrinks and retries once the error names max_tokens.
    let maxTokens = Math.min(options?.maxTokens ?? this.config.maxTokens, ceiling);
    const body = async () => JSON.stringify({
      model: this.config.model.model,
      messages: await openAiWireMessages(messages, this.config.workspace, this.config.model, this.config.home),
      max_tokens: maxTokens,
      ...(this.config.model.capabilities?.temperature === false ? {} : { temperature: this.config.temperature }),
      stream: true,
      // OpenAI-compatible servers (e.g. vLLM) omit usage from the stream
      // unless explicitly requested; the TUI token counters depend on it.
      stream_options: { include_usage: true },
      ...modelThinkingFields(this.config, options, maxTokens),
      ...(tools.length ? { tools, tool_choice: "auto" } : {}),
    });
    let payload = await body();
    let budgetRejections = 0;
    const retries = options?.maxRetries ?? this.config.maxRetries ?? 3;
    for (let attempt = 0; ; attempt += 1) {
      signal.throwIfAborted();
      const controller = new AbortController();
      const timeoutMs = options?.timeoutMs ?? this.config.timeoutMs;
      const timeout = setTimeout(() => controller.abort(new Error(`model timed out after ${timeoutMs / 1000}s`)), timeoutMs);
      const abort = () => controller.abort(signal.reason ?? new Error("aborted"));
      signal.addEventListener("abort", abort, { once: true });
      let response: Response | undefined;
      let backoff: number | undefined;
      try {
        response = await interactionFetch(this.config, attempt, endpoint(this.config.model.baseUrl), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream, application/json",
            ...(this.config.model.apiKey ? { authorization: `Bearer ${this.config.model.apiKey}` } : {}),
            ...goRequestHeaders(this.config.model, options?.conversationId ?? this.sessionId),
          },
          body: payload,
          signal: controller.signal,
        });
        if (!response.ok) {
          const responseBody = await response.text();
          // Providers cap output per model, and the limits are not discoverable
          // for most of them. When the error names that limit, ask for less
          // instead of failing a task the model could finish in two replies.
          if (response.status === 400 && budgetRejections < 6 && maxTokens > 4_096
            && /max[_ ]?(?:output|completion)?[_ ]?tokens|maximum.{0,20}tokens|too many tokens|context length/iu.test(responseBody)) {
            budgetRejections += 1;
            maxTokens = Math.max(4_096, Math.floor(maxTokens / 2));
            noteOutputCeiling(this.config, maxTokens);
            payload = await body();
            onNotice?.(`模型拒绝 ${maxTokens * 2} 的输出预算，改用 ${maxTokens} token 重试（provider 上限未知）`);
            continue;
          }
          const error = new Error(`model HTTP ${response.status}: ${responseBody.slice(0, 4000)}`);
          if (!retryableBody(response.status, responseBody) || attempt >= retries) throw error;
          backoff = modelRetryDelay(response, attempt, this.config.model.provider);
          onNotice?.(`模型返回 HTTP ${response.status}，${(backoff / 1000).toFixed(1)}s 后重试（第 ${attempt + 2}/${retries + 1} 次）`);
        } else {
          const type = response.headers.get("content-type") || "";
          if (!type.includes("text/event-stream")) {
            const data = await response.json() as Record<string, unknown>;
            return this.fromJson(data, onDelta);
          }
          if (!response.body) throw new Error("model returned an empty stream");
          // Do not retry after streaming starts: callbacks may already have rendered output.
          clearTimeout(timeout);
          return await this.consumeStream(response.body, onDelta, controller, onNotice, options?.thinkingTimeoutMs, signal, toolNames(tools));
        }
      } catch (error) {
        if (signal.aborted || response?.ok || attempt >= retries) throw error;
        if (error instanceof Error && error.message.startsWith("model HTTP ")) throw error;
        // Reached for transport failures and idle timeouts — the two cases where
        // the user would otherwise watch a silent spinner for minutes.
        onNotice?.(`模型请求中断（${describeModelError(error)}），即将重试（第 ${attempt + 2}/${retries + 1} 次）`);
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
      }
      await wait(backoff ?? modelRetryDelay(response, attempt, this.config.model.provider), signal);
    }
  }

  private fromJson(data: Record<string, unknown>, onDelta?: DeltaHandler): CompletionResult {
    const choices = Array.isArray(data.choices) ? data.choices : [];
    const choice = (choices[0] ?? {}) as Record<string, unknown>;
    const message = choice.message && typeof choice.message === "object" ? choice.message as Record<string, unknown> : {};
    const content = typeof message.content === "string" ? message.content : "";
    const reasoning = typeof message.reasoning_content === "string"
      ? message.reasoning_content
      : typeof message.reasoning === "string" ? message.reasoning : "";
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls as ToolCall[] : [];
    // A gateway that leaves DeepSeek's XML-style calls in the text would
    // otherwise print the markup as an answer and never run the tool.
    const recovered = recoverTextToolCalls(content);
    const calls = [...toolCalls, ...recovered.toolCalls];
    const check = validateCompletion(recovered.content, calls, choice.finish_reason);
    if (reasoning) onDelta?.(reasoning, "reasoning");
    if (recovered.content) onDelta?.(recovered.content, "content");
    const usage = data.usage && typeof data.usage === "object" ? data.usage as Record<string, unknown> : {};
    return finalizeCompletion(check, recovered.content, reasoning, calls, usageDetails(usage));
  }

  private async consumeStream(stream: ReadableStream<Uint8Array>, onDelta: DeltaHandler | undefined, controller: AbortController, onNotice?: NoticeHandler, idleOverrideMs?: number, signal?: AbortSignal, known = new Set<string>()): Promise<CompletionResult> {
    const toolSlots = new Map<number, ToolCall>();
    let finished = false;
    let finishReason: unknown;
    let content = "";
    let reasoning = "";
    let usage: { input: number; output: number; cached?: number; reasoning?: number } = { input: 0, output: 0 };

    const idleTimeout = idleOverrideMs ?? this.config.thinkingTimeoutMs ?? Math.max(this.config.timeoutMs, 600_000);
    // Announce the stall before aborting: a 10-minute silence is indistinguishable
    // from a hang, and the retry that follows starts the clock over again.
    const idleAbort = () => {
      onNotice?.(`模型已 ${idleTimeout / 1000}s 没有任何输出，已中断本次请求（服务端可能卡住或网络中断）`);
      controller.abort(new Error(`model stream idle timeout after ${idleTimeout / 1000}s`));
    };
    let timer = setTimeout(idleAbort, idleTimeout);
    let failure: unknown;
    try {
      for await (const raw of sseData(stream, controller.signal)) {
        clearTimeout(timer);
        timer = setTimeout(idleAbort, idleTimeout);
        if (raw.trim() === "[DONE]") { finished = true; break; }
        const data = parseModelEvent(raw);
        if (data.usage && typeof data.usage === "object") {
          // Late chunks repeat the same totals; keep the largest so a partial
          // prefetch chunk cannot shrink the counters already reported.
          const reported = usageDetails(data.usage as Record<string, unknown>);
          const cached = Math.max(reported.cached ?? 0, usage.cached ?? 0);
          const reasoningTokens = Math.max(reported.reasoning ?? 0, usage.reasoning ?? 0);
          usage = { input: reported.input || usage.input, output: reported.output || usage.output,
            ...(reported.cached !== undefined || usage.cached !== undefined ? { cached } : {}), ...(reasoningTokens > 0 ? { reasoning: reasoningTokens } : {}) };
        }
        const choices = Array.isArray(data.choices) ? data.choices : [];
        const choice = (choices[0] ?? {}) as Record<string, unknown>;
        if (choice.finish_reason != null) { finishReason = choice.finish_reason; finished = true; }
        const delta = choice.delta && typeof choice.delta === "object" ? choice.delta as Record<string, unknown> : {};
        const reasoningFragment = typeof delta.reasoning_content === "string"
          ? delta.reasoning_content
          : typeof delta.reasoning === "string" ? delta.reasoning : "";
        if (reasoningFragment) {
          reasoning += reasoningFragment;
          onDelta?.(reasoningFragment, "reasoning");
        }
        if (typeof delta.content === "string") {
          content += delta.content;
          onDelta?.(delta.content, "content");
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const fragment of delta.tool_calls) mergeToolCall(toolSlots, fragment as Record<string, unknown>, known);
        }
      }
    } catch (error) {
      failure = error;
    } finally { clearTimeout(timer); }
    if (signal?.aborted) throw signal.reason ?? failure ?? new Error("aborted");
    const calls = [...toolSlots.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
    if (!finished) {
      // A dropped connection or an idle stall after real output is recoverable:
      // keep the text and let the runner ask for the rest, rather than throwing
      // a long answer away. Provider-declared errors still surface as errors.
      const declared = failure instanceof Error
        && /model stream error|model returned malformed|model returned invalid|model SSE event exceeds/u.test(failure.message);
      if (declared && !(this.config.model.provider === "opencode-go" && recoverableGoStreamError(failure))) throw failure;
      if (content || reasoning || calls.length) {
        onNotice?.(failure
          ? `模型连接在输出中途中断（${describeModelError(failure)}），已保留已收到的内容并继续`
          : "模型连接在输出中途中断，已保留已收到的内容并继续");
        return { content, reasoning, toolCalls: [], usage, truncated: true, streamEnded: true };
      }
      throw failure ?? new Error("model stream ended before completion; partial response was not accepted");
    }
    const recovered = recoverTextToolCalls(content);
    const allCalls = [...calls, ...recovered.toolCalls];
    const check = validateCompletion(recovered.content, allCalls, finishReason);
    return finalizeCompletion(check, recovered.content, reasoning, allCalls, usage);
  }
}
