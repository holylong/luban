import type { ChatMessage, LubanConfig, ToolCall } from "./types.js";
import { resolveImageParts } from "./vision.js";
import { interactionFetch } from "./interaction-log.js";
import { finalizeCompletion, MAX_OUTPUT_TOKENS, usageDetails } from "./openai.js";
import type { CompletionResult, DeltaHandler, NoticeHandler, ModelRequestOptions } from "./openai.js";
import { modelThinkingFields } from "./model-controls.js";

import { parseModelEvent, sseData, validateCompletion } from "./sse.js";
import { parseToolArguments } from "./json-args.js";
import { isFreeQuotaError } from "./model-errors.js";
import { recoverTextToolCalls } from "./tool-call-text.js";
import { randomUUID } from "node:crypto";
import { goRequestHeaders, modelRetryDelay, recoverableGoStreamError } from "./opencode-go.js";
import { splitPrompt } from "./wire.js";

type JsonObject = Record<string, unknown>;

function endpoint(baseUrl: string): string {
  const value = baseUrl.replace(/\/$/, "") || "https://api.anthropic.com/v1";
  return value.endsWith("/messages") ? value : `${value}/messages`;
}

function parseArguments(value: string): JsonObject {
  try {
    const parsed = parseToolArguments(value || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as JsonObject : {};
  } catch { return {}; }
}

async function anthropicMessages(messages: ChatMessage[], workspace: string, home: string): Promise<{ system: JsonObject[]; messages: JsonObject[] }> {
  const { head, conversation, runtime } = splitPrompt(messages);
  // Explicit breakpoints are the only way Anthropic caches anything: the prefix
  // up to a marked block is reused. The head holds tools + system, the last
  // message caches the conversation as it grows. Both are cheap and the API
  // silently ignores a prefix below the model's minimum.
  const system: JsonObject[] = head ? [{ type: "text", text: head, cache_control: { type: "ephemeral" } }] : [];
  const output: JsonObject[] = [];
  for (const message of conversation) {
    if (message.role === "tool") {
      const block = { type: "tool_result", tool_use_id: message.tool_call_id, content: message.content || "" };
      const previous = output.at(-1);
      if (previous?.role === "user" && Array.isArray(previous.content) && (previous.content as JsonObject[]).every((item) => item.type === "tool_result")) {
        (previous.content as JsonObject[]).push(block);
      } else output.push({ role: "user", content: [block] });
      continue;
    }
    if (message.role === "assistant" && message.tool_calls?.length) {
      const content: JsonObject[] = [];
      if (message.content) content.push({ type: "text", text: message.content });
      for (const call of message.tool_calls) content.push({
        type: "tool_use", id: call.id, name: call.function.name, input: parseArguments(call.function.arguments),
      });
      output.push({ role: "assistant", content });
    } else if (message.images?.length && (message.role === "user" || message.role === "assistant")) {
      const content: JsonObject[] = [];
      if (message.content) content.push({ type: "text", text: message.content });
      for (const image of await resolveImageParts(workspace, message.images, home)) {
        content.push({ type: "image", source: { type: "base64", media_type: image.mime, data: image.base64 } });
      }
      output.push({ role: message.role, content });
    } else output.push({ role: message.role, content: message.content || "" });
  }
  // Plan state and recorded checks are re-emitted after the transcript so a
  // change cannot invalidate the cached prefix behind them.
  if (runtime.length) output.push({ role: "user", content: runtime.map((record: string) => ({ type: "text", text: record })) });
  const last = output.at(-1);
  if (last) {
    if (typeof last.content === "string") {
      if (last.content) last.content = [{ type: "text", text: last.content, cache_control: { type: "ephemeral" } }];
    } else if (Array.isArray(last.content) && last.content.length) {
      const finalBlock = last.content.at(-1) as JsonObject;
      finalBlock.cache_control = { type: "ephemeral" };
    }
  }
  return { system, messages: output };
}

function transient(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status === 529 || status >= 500;
}

/** Anthropic gateways also surface overload as 400/403 with a retryable phrase. */
function retryableAnthropicBody(status: number, body: string): boolean {
  // An exhausted free allowance is a quota decision, not a transient 429.
  if (isFreeQuotaError(body)) return false;
  if (transient(status)) return true;
  if (status !== 400 && status !== 403 && status !== 413) return false;
  return /overloaded|rate[ -]?limit|try again|temporarily unavailable|service unavailable/i.test(body);
}

async function delay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason ?? new Error("aborted")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export class AnthropicClient {
  private readonly sessionId = randomUUID();
  constructor(private readonly config: LubanConfig) {}

  async complete(messages: ChatMessage[], tools: Array<Record<string, unknown>>, signal: AbortSignal, onDelta?: DeltaHandler, onNotice?: NoticeHandler, options?: ModelRequestOptions): Promise<CompletionResult> {
    const converted = await anthropicMessages(messages, this.config.workspace, this.config.home);
    const anthropicTools = tools.map((entry) => {
      const fn = entry.function as JsonObject;
      return { name: fn.name, description: fn.description, input_schema: fn.parameters };
    });
    const retries = options?.maxRetries ?? this.config.maxRetries ?? 3;
    const timeoutMs = options?.timeoutMs ?? this.config.timeoutMs;
    // Claude models differ here too; an explicit provider limit wins over the
    // conservative default this client used for every Anthropic model.
    const declared = this.config.model.capabilities?.maxOutputTokens;
    const maxTokens = Math.min(options?.maxTokens ?? this.config.maxTokens,
      declared && declared > 0 ? Math.min(MAX_OUTPUT_TOKENS * 4, Math.floor(declared)) : MAX_OUTPUT_TOKENS);
    const thinkingFields = modelThinkingFields(this.config, options, maxTokens);
    const thinkingType = (thinkingFields.thinking as { type?: string } | undefined)?.type;
    for (let attempt = 0; ; attempt += 1) {
      signal.throwIfAborted();
      const controller = new AbortController();
      const abort = () => controller.abort(signal.reason ?? new Error("aborted"));
      const timer = setTimeout(() => controller.abort(new Error(`model timed out after ${timeoutMs / 1_000}s`)), timeoutMs);
      signal.addEventListener("abort", abort, { once: true });
      try {
        const response = await interactionFetch(this.config, attempt, endpoint(this.config.model.baseUrl), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "anthropic-version": "2023-06-01",
            ...(this.config.model.apiKey ? { "x-api-key": this.config.model.apiKey } : {}),
            ...goRequestHeaders(this.config.model, options?.conversationId ?? this.sessionId),
          },
          body: JSON.stringify({
            model: this.config.model.model,
            ...(converted.system.length ? { system: converted.system } : {}),
            messages: converted.messages,
            max_tokens: maxTokens,
            ...thinkingFields,
            ...(this.config.model.capabilities?.temperature === false || thinkingType === "enabled" || thinkingType === "adaptive" ? {} : { temperature: this.config.temperature }),
            stream: true,
            ...(anthropicTools.length ? { tools: anthropicTools } : {}),
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          const body = await response.text();
          if (retryableAnthropicBody(response.status, body) && attempt < retries) {
            const backoff = modelRetryDelay(response, attempt, this.config.model.provider);
            onNotice?.(`模型返回 HTTP ${response.status}，${(backoff / 1000).toFixed(1)}s 后重试（第 ${attempt + 2}/${retries + 1} 次）`);
            await delay(backoff, signal);
            continue;
          }
          throw new Error(`model HTTP ${response.status}: ${body.slice(0, 600)}`);
        }
        if ((response.headers.get("content-type") || "").includes("text/event-stream")) {
          if (!response.body) throw new Error("model returned an empty stream");
          clearTimeout(timer);
          return await this.consumeStream(response.body, onDelta, controller, onNotice, signal, options?.thinkingTimeoutMs);
        }
        const data = await response.json() as JsonObject;
        const blocks = Array.isArray(data.content) ? data.content as JsonObject[] : [];
        const content = blocks.filter((block) => block.type === "text").map((block) => String(block.text || "")).join("");
        const reasoning = blocks.filter((block) => block.type === "thinking").map((block) => String(block.thinking || "")).join("");
        const toolCalls: ToolCall[] = blocks.filter((block) => block.type === "tool_use").map((block) => ({
          id: String(block.id || ""), type: "function", function: { name: String(block.name || ""), arguments: JSON.stringify(block.input ?? {}) },
        }));
        const recovered = recoverTextToolCalls(content);
        const calls = [...toolCalls, ...recovered.toolCalls];
        const check = validateCompletion(recovered.content, calls, data.stop_reason);
        if (reasoning) onDelta?.(reasoning, "reasoning");
        if (recovered.content) onDelta?.(recovered.content, "content");
        const usage = data.usage && typeof data.usage === "object" ? data.usage as JsonObject : {};
        return finalizeCompletion(check, recovered.content, reasoning, calls, usageDetails(usage));
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      }
    }
  }

  private async consumeStream(stream: ReadableStream<Uint8Array>, onDelta: DeltaHandler | undefined, controller: AbortController, onNotice?: NoticeHandler, signal?: AbortSignal, idleOverrideMs?: number): Promise<CompletionResult> {
    const toolSlots = new Map<number, ToolCall>();
    // Declared block index -> slot. A relay that reuses one index for parallel
    // tool_use blocks would otherwise overwrite the earlier call.
    const blockKeys = new Map<number, number>();
    let finished = false;
    let finishReason: unknown;
    let content = "";
    let reasoning = "";
    let usage: { input: number; output: number; cached?: number; reasoning?: number } = { input: 0, output: 0 };
    const idleTimeout = idleOverrideMs ?? this.config.thinkingTimeoutMs ?? Math.max(this.config.timeoutMs, 600_000);
    const idleAbort = () => {
      onNotice?.(`模型已 ${idleTimeout / 1000}s 没有任何输出，中断本次请求`);
      controller.abort(new Error(`model stream idle timeout after ${idleTimeout / 1000}s`));
    };
    let timer = setTimeout(idleAbort, idleTimeout);
    let failure: unknown;
    try {
      for await (const raw of sseData(stream, controller.signal)) {
        clearTimeout(timer);
        timer = setTimeout(idleAbort, idleTimeout);
        const data = parseModelEvent(raw);
        if (data.type === "message_stop") { finished = true; break; }
        const message = data.message && typeof data.message === "object" ? data.message as JsonObject : {};
        const usageEvent = (data.usage && typeof data.usage === "object" ? data.usage : message.usage) as JsonObject | undefined;
        if (usageEvent) {
          const reported = usageDetails(usageEvent);
          const cached = Math.max(reported.cached ?? 0, usage.cached ?? 0);
          const reasoningTokens = Math.max(reported.reasoning ?? 0, usage.reasoning ?? 0);
          usage = { input: reported.input || usage.input, output: reported.output || usage.output,
            ...(cached > 0 ? { cached } : {}), ...(reasoningTokens > 0 ? { reasoning: reasoningTokens } : {}) };
        }
        const index = Number(data.index ?? 0);
        const block = data.content_block && typeof data.content_block === "object" ? data.content_block as JsonObject : {};
        if (block.type === "tool_use") {
          const id = String(block.id || "");
          const held = toolSlots.get(index);
          const key = held && id && held.id && held.id !== id ? Math.max(...toolSlots.keys()) + 1 : index;
          blockKeys.set(index, key);
          toolSlots.set(key, { id, type: "function", function: { name: String(block.name || ""), arguments: "" } });
        }
        const delta = data.delta && typeof data.delta === "object" ? data.delta as JsonObject : {};
        if (delta.stop_reason != null) finishReason = delta.stop_reason;
        if (typeof delta.text === "string") { content += delta.text; onDelta?.(delta.text, "content"); }
        if (typeof delta.thinking === "string") { reasoning += delta.thinking; onDelta?.(delta.thinking, "reasoning"); }
        if (typeof delta.partial_json === "string") {
          const slot = toolSlots.get(blockKeys.get(index) ?? index);
          if (slot) slot.function.arguments += delta.partial_json;
        }
      }
    } catch (error) {
      failure = error;
    } finally { clearTimeout(timer); }
    if (signal?.aborted) throw signal.reason ?? failure ?? new Error("aborted");
    if (!finished) {
      // Same recovery as the OpenAI client: a dropped or stalled stream keeps
      // the text it already produced and lets the runner ask for the rest.
      const declared = failure instanceof Error
        && /model stream error|model returned malformed|model returned invalid|model SSE event exceeds/u.test(failure.message);
      if (declared && !(this.config.model.provider === "opencode-go" && recoverableGoStreamError(failure))) throw failure;
      if (content || reasoning || toolSlots.size) {
        onNotice?.("模型连接在输出中途中断，已保留已收到的内容并继续");
        return { content, reasoning, toolCalls: [], usage, truncated: true, streamEnded: true };
      }
      throw failure ?? new Error("model stream ended before message_stop; partial response was not accepted");
    }
    for (const call of toolSlots.values()) if (!call.function.arguments) call.function.arguments = "{}";
    const recovered = recoverTextToolCalls(content);
    const calls = [...toolSlots.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
    const allCalls = [...calls, ...recovered.toolCalls];
    const check = validateCompletion(recovered.content, allCalls, finishReason);
    return finalizeCompletion(check, recovered.content, reasoning, allCalls, usage);
  }
}
