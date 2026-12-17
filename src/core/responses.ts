import type { ChatMessage, LubanConfig, ToolCall } from "./types.js";
import { resolveImageParts } from "./vision.js";
import { interactionFetch } from "./interaction-log.js";
import { finalizeCompletion, modelOutputCeiling, usageDetails } from "./openai.js";
import type { CompletionResult, DeltaHandler, NoticeHandler, ModelRequestOptions } from "./openai.js";
import { modelThinkingFields } from "./model-controls.js";
import { parseModelEvent, sseData } from "./sse.js";
import { recoverTextToolCalls } from "./tool-call-text.js";
import { describeModelError, isFreeQuotaError } from "./model-errors.js";
import { randomUUID } from "node:crypto";
import { goRequestHeaders, modelRetryDelay, recoverableGoStreamError } from "./opencode-go.js";
import { splitPrompt } from "./wire.js";
import { PLAN_MARKER, VERIFICATION_MARKER } from "./plan.js";

type JsonObject = Record<string, unknown>;

export interface CodexTurnState {
  token?: string;
}

const CODEX_TURN_HEADER = "x-codex-turn-state";

interface CodexOutput {
  scope: string;
  items: JsonObject[];
  content: string;
  toolCalls: ToolCall[];
}

const codexCompletions = new WeakMap<CompletionResult, CodexOutput>();
const codexMessages = new WeakMap<ChatMessage, CodexOutput>();

const CODEX_RUNTIME_HISTORY_LIMIT = 8_000;

/** Keep previously sent runtime snapshots at their original conversation positions. */
export class CodexRuntimeHistory {
  private instructions = "";
  private conversation: string[] = [];
  private snapshots: Array<{ offset: number; text: string }> = [];

  append(instructions: string, input: JsonObject[], records: string[]): JsonObject[] {
    const current = records.join("\n\n");
    if (!current && !this.snapshots.length) return input;

    const conversation = input.map((item) => JSON.stringify(item));
    const extendsHistory = instructions === this.instructions
      && this.conversation.every((item, index) => item === conversation[index]);
    if (!extendsHistory) this.snapshots = [];

    const last = this.snapshots.at(-1);
    if (current !== (last?.text ?? "")) {
      if (last?.offset === input.length) this.snapshots.pop();
      this.snapshots.push({ offset: input.length, text: current });
    }
    if (this.snapshots.reduce((size, snapshot) => size + snapshot.text.length + 100, 0) > CODEX_RUNTIME_HISTORY_LIMIT) {
      this.snapshots = current ? [{ offset: input.length, text: current }] : [];
    }
    this.instructions = instructions;
    this.conversation = this.snapshots.length ? conversation : [];
    const assembled: JsonObject[] = [];
    let offset = 0;
    for (const snapshot of this.snapshots) {
      assembled.push(...input.slice(offset, snapshot.offset), {
        role: "user",
        content: [{ type: "input_text", text: "[luban runtime snapshot] The latest snapshot supersedes earlier plan and verification snapshots.\n"
          + (snapshot.text || "No current plan or verification records.") }],
      });
      offset = snapshot.offset;
    }
    return assembled.concat(input.slice(offset));
  }
}

export function retainCodexOutput(completion: CompletionResult, message: ChatMessage): void {
  const output = codexCompletions.get(completion);
  if (output) codexMessages.set(message, output);
}

function saveCodexOutput(scope: string | undefined, output: unknown, result: CompletionResult): CompletionResult {
  if (!scope || result.truncated || !Array.isArray(output) || !output.length) return result;
  const items = output as JsonObject[];
  if (!items.every((item) => item?.type === "message" || item?.type === "function_call"
    || (item?.type === "reasoning" && typeof item.encrypted_content === "string"))) return result;
  codexCompletions.set(result, { scope, items, ...outputItemsToResult(items) });
  return result;
}

export function responsesEndpoint(baseUrl: string): string {
  const value = baseUrl.replace(/\/$/, "");
  if (value.endsWith("/responses")) return value;
  if (value.endsWith("/chat/completions")) return value.slice(0, -"/chat/completions".length) + "/responses";
  if (!value) return "https://api.openai.com/v1/responses";
  return `${value}/responses`;
}

/** Convert a chat transcript into Responses API input items. */
export async function responsesInput(messages: ChatMessage[], workspace = "", codexScope?: string,
  codexRuntime?: CodexRuntimeHistory, home?: string): Promise<{ instructions: string; input: JsonObject[] }> {
  // Only the stable head becomes `instructions`; volatile plan/verification
  // records are appended as input items so a change there cannot invalidate the
  // cached prompt prefix. See `splitPrompt`.
  const { head: instructions, conversation, runtime } = splitPrompt(messages);
  const input: JsonObject[] = [];
  for (const message of conversation) {
    const original = codexScope ? codexMessages.get(message) : undefined;
    if (original && original.scope === codexScope && original.content === message.content
      && JSON.stringify(original.toolCalls) === JSON.stringify(message.tool_calls ?? [])) {
      input.push(...original.items);
      continue;
    }
    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id || "",
        output: String(message.content ?? ""),
      });
      continue;
    }
    if (message.role === "assistant" && message.tool_calls?.length) {
      if (message.content?.trim()) {
        input.push({ role: "assistant", content: [{ type: "output_text", text: message.content }] });
      }
      for (const call of message.tool_calls) {
        input.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments || "{}" });
      }
      continue;
    }
    const parts: JsonObject[] = [{ type: message.role === "assistant" ? "output_text" : "input_text", text: String(message.content ?? "") }];
    if (message.images?.length && (message.role === "user" || message.role === "assistant")) {
      for (const image of await resolveImageParts(workspace, message.images, home)) {
        parts.push({ type: "input_image", image_url: `data:${image.mime};base64,${image.base64}` });
      }
    }
    input.push({ role: message.role, content: parts });
  }
  const snapshots: string[] = [];
  const trailing: JsonObject[] = [];
  for (const record of runtime) {
    if (codexRuntime && (record.startsWith(PLAN_MARKER) || record.startsWith(VERIFICATION_MARKER))) {
      snapshots.push(record);
    } else {
      trailing.push({ role: "user", content: [{ type: "input_text", text: record }] });
    }
  }
  return { instructions, input: (codexRuntime?.append(instructions, input, snapshots) ?? input).concat(trailing) };
}

/**
 * Keywords the ChatGPT backend refuses to compile inside a tool schema. MCP
 * servers publish whatever their own schema builder emits — zod refinements
 * turn into `if`/`then`/`else`, and `not`, `propertyNames`, `patternProperties`,
 * `uniqueItems` and the `dependent*`/`unevaluated*` family are just as
 * unsupported — and a single one of them rejects the whole request with
 * `Invalid schema for 'tools[n].parameters'`. The runtime validation that the
 * dropped keyword expressed still happens in the tool itself, so sending the
 * remaining shape is safe.
 */
const UNCOMPILABLE_SCHEMA_KEYS = new Set([
  "if", "then", "else", "not", "propertyNames", "patternProperties", "uniqueItems",
  "dependentSchemas", "dependentRequired", "unevaluatedProperties", "unevaluatedItems",
]);

function compilableSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compilableSchema);
  if (!value || typeof value !== "object") return value;
  const kept: JsonObject = {};
  for (const [key, child] of Object.entries(value)) {
    if (UNCOMPILABLE_SCHEMA_KEYS.has(key)) continue;
    kept[key] = compilableSchema(child);
  }
  return kept;
}

export function responsesTools(tools: Array<Record<string, unknown>>): JsonObject[] {
  return tools.map((entry) => {
    const fn = entry.function as JsonObject;
    return { type: "function", name: fn.name, description: fn.description,
      parameters: compilableSchema(fn.parameters ?? { type: "object" }) };
  });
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

/**
 * The Responses API reports output-budget exhaustion as an incomplete response.
 * `content_filter` is the one incomplete reason that is a real stop.
 */
function incompleteReason(value: JsonObject | undefined): string | undefined {
  if (!value || String(value.status || "") !== "incomplete") return undefined;
  const details = (value.incomplete_details ?? {}) as JsonObject;
  const reason = String(details.reason || "incomplete");
  return reason === "content_filter" ? undefined : reason;
}

/**
 * Some gateways (ChatGPT's own /backend-api/codex) stream SSE without any
 * content-type header. Peek the first bytes so the stream is not mistaken for
 * a JSON body, then replay them to the caller.
 */
async function peekBody(body: ReadableStream<Uint8Array>, size = 64): Promise<{ stream: ReadableStream<Uint8Array>; prefix: string }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < size) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      return (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      })();
    },
    cancel(reason) { void reader.cancel(reason).catch(() => undefined); },
  });
  return { stream, prefix: new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))) };
}

function outputItemsToResult(output: unknown, onDelta?: DeltaHandler): { content: string; toolCalls: ToolCall[] } {
  const items = Array.isArray(output) ? output as JsonObject[] : [];
  let content = "";
  const toolCalls: ToolCall[] = [];
  for (const item of items) {
    if (item.type === "message") {
      const parts = Array.isArray(item.content) ? item.content as JsonObject[] : [];
      for (const part of parts) {
        if ((part.type === "output_text" || part.type === "input_text") && typeof part.text === "string") content += part.text;
      }
    } else if (item.type === "function_call") {
      toolCalls.push({
        id: String(item.call_id || item.id || ""),
        type: "function",
        function: { name: String(item.name || ""), arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}) },
      });
    }
  }
  if (content) onDelta?.(content, "content");
  return { content, toolCalls };
}

/** Native OpenAI Responses API client (streaming SSE + JSON fallback). */
export class ResponsesClient {
  private readonly sessionId = randomUUID();
  constructor(private readonly config: LubanConfig, private readonly promptCacheKey?: string,
    private readonly codexScope?: string, private readonly codexRuntime?: CodexRuntimeHistory,
    private readonly codexTurn?: CodexTurnState) {}

  async complete(
    messages: ChatMessage[],
    tools: Array<Record<string, unknown>>,
    signal: AbortSignal,
    onDelta?: DeltaHandler,
    onNotice?: NoticeHandler,
    options?: ModelRequestOptions,
  ): Promise<CompletionResult> {
    const converted = await responsesInput(messages, this.config.workspace, this.codexScope, this.codexRuntime, this.config.home);
    const body = JSON.stringify({
      model: this.config.model.model,
      ...(converted.instructions ? { instructions: converted.instructions } : {}),
      input: converted.input,
      ...(this.promptCacheKey ? { prompt_cache_key: this.promptCacheKey } : {}),
      ...(this.codexScope ? { include: ["reasoning.encrypted_content"] } : {}),
      max_output_tokens: Math.min(options?.maxTokens ?? this.config.maxTokens, modelOutputCeiling(this.config)),
      ...modelThinkingFields(this.config, options, Math.min(options?.maxTokens ?? this.config.maxTokens, modelOutputCeiling(this.config))),
      ...(this.config.model.capabilities?.temperature === false ? {} : { temperature: this.config.temperature }),
      stream: true,
      store: false,
      ...(tools.length ? { tools: responsesTools(tools), tool_choice: "auto" } : {}),
    });
    const retries = options?.maxRetries ?? this.config.maxRetries ?? 3;
    const timeoutMs = options?.timeoutMs ?? this.config.timeoutMs;
    for (let attempt = 0; ; attempt += 1) {
      signal.throwIfAborted();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(new Error(`model timed out after ${timeoutMs / 1000}s`)), timeoutMs);
      const abort = () => controller.abort(signal.reason ?? new Error("aborted"));
      signal.addEventListener("abort", abort, { once: true });
      let response: Response | undefined;
      let failure: unknown;
      try {
        response = await interactionFetch(this.config, attempt, responsesEndpoint(this.config.model.baseUrl), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream, application/json",
            ...(this.config.model.apiKey ? { authorization: `Bearer ${this.config.model.apiKey}` } : {}),
            ...(this.codexTurn?.token ? { [CODEX_TURN_HEADER]: this.codexTurn.token } : {}),
            ...goRequestHeaders(this.config.model, options?.conversationId ?? this.sessionId),
          },
          body,
          signal: controller.signal,
        });
        if (!response.ok) {
          const responseBody = await response.text();
          if (response.status === 404) {
            throw new Error(`model HTTP 404: this gateway has no Responses endpoint (${responsesEndpoint(this.config.model.baseUrl)}). Use api "openai" for Chat Completions. ${responseBody.slice(0, 500)}`);
          }
          const error = new Error(`model HTTP ${response.status}: ${responseBody.slice(0, 4000)}`);
          if (!retryableBody(response.status, responseBody) || attempt >= retries) throw error;
        } else {
          const turnToken = response.headers.get(CODEX_TURN_HEADER);
          if (this.codexTurn && turnToken) this.codexTurn.token ??= turnToken;
          const type = response.headers.get("content-type") || "";
          if (!type && response.body) {
            const { stream, prefix } = await peekBody(response.body);
            if (/^\s*(?:data:|event:|id:|:)/.test(prefix)) {
              clearTimeout(timeout);
              return await this.consumeStream(stream, onDelta, controller, onNotice, signal, options?.thinkingTimeoutMs);
            }
            const rest = await new Response(stream).text();
            return this.fromJson(JSON.parse(prefix + rest) as JsonObject, onDelta);
          }
          if (!type.includes("text/event-stream")) {
            const data = await response.json() as JsonObject;
            return this.fromJson(data, onDelta);
          }
          if (!response.body) throw new Error("model returned an empty stream");
          // Do not retry after streaming starts: callbacks may already have rendered output.
          clearTimeout(timeout);
          return await this.consumeStream(response.body, onDelta, controller, onNotice, signal, options?.thinkingTimeoutMs);
        }
      } catch (error) {
        if (signal.aborted || response?.ok || attempt >= retries) throw error;
        if (error instanceof Error && error.message.startsWith("model HTTP ")) throw error;
        failure = error;
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
      }
      const backoff = modelRetryDelay(response, attempt, this.config.model.provider);
      onNotice?.(`${response ? `模型返回 HTTP ${response.status}` : `模型请求中断（${describeModelError(failure)}）`}，${(backoff / 1000).toFixed(1)}s 后重试（第 ${attempt + 2}/${retries + 1} 次）`);
      await wait(backoff, signal);
    }
  }

  private fromJson(data: JsonObject, onDelta?: DeltaHandler): CompletionResult {
    if (data.error && typeof data.error === "object") {
      const error = data.error as JsonObject;
      throw new Error(`model stream error: ${String(error.message ?? error.type ?? "unknown provider error").slice(0, 600)}`);
    }
    const { content, toolCalls } = outputItemsToResult(data.output, onDelta);
    if (data.status === "failed") {
      throw new Error(`model response failed: ${JSON.stringify(data.error ?? "").slice(0, 400)}`);
    }
    const truncated = incompleteReason(data) !== undefined;
    const usage = data.usage && typeof data.usage === "object" ? data.usage as JsonObject : {};
    const recovered = recoverTextToolCalls(content);
    return saveCodexOutput(this.codexScope, data.output,
      finalizeCompletion({ truncated }, recovered.content, "", [...toolCalls, ...recovered.toolCalls], usageDetails(usage)));
  }

  private async consumeStream(stream: ReadableStream<Uint8Array>, onDelta: DeltaHandler | undefined, controller: AbortController, onNotice?: NoticeHandler, signal?: AbortSignal, idleOverrideMs?: number): Promise<CompletionResult> {
    let content = "";
    const argBuffers = new Map<string, { name: string; arguments: string; order: number }>();
    let order = 0;
    let usage: { input: number; output: number; cached?: number; reasoning?: number } = { input: 0, output: 0 };
    let finished = false;
    let incomplete = false;
    let finalOutput: unknown;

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
        const type = String(data.type || "");
        if (type === "response.completed" || type === "response.complete") {
          const response = data.response as JsonObject | undefined;
          if (response) {
            const reported = usageDetails(response.usage as JsonObject | undefined);
            const cached = Math.max(reported.cached ?? 0, usage.cached ?? 0);
            const reasoningTokens = Math.max(reported.reasoning ?? 0, usage.reasoning ?? 0);
            usage = { input: reported.input || usage.input, output: reported.output || usage.output,
              ...(reported.cached !== undefined || usage.cached !== undefined ? { cached } : {}), ...(reasoningTokens > 0 ? { reasoning: reasoningTokens } : {}) };
            if (Array.isArray(response.output) && (response.output as unknown[]).length) {
              finalOutput = response.output;
              const parsed = outputItemsToResult(response.output, undefined);
              // Deltas already streamed; only adopt tool calls + missing text here.
              if (!content) content = parsed.content;
              for (const call of parsed.toolCalls) {
                if (![...argBuffers.values()].some((slot) => slot.name === call.function.name && slot.arguments === call.function.arguments)) {
                  argBuffers.set(call.id || `call-${order}`, { name: call.function.name, arguments: call.function.arguments, order: order++ });
                }
              }
            }
          }
          finished = true;
          break;
        }
        if (type === "response.incomplete" && incompleteReason(data.response as JsonObject | undefined) !== undefined) {
          // The provider ran out of output budget. Keep what streamed and let the
          // caller continue; only a content filter is a real stop.
          incomplete = true;
          finished = true;
          break;
        }
        if (type === "response.failed" || type === "response.incomplete" || type === "error") {
          throw new Error(`model stream error: ${JSON.stringify(data.response ?? data.error ?? data).slice(0, 600)}`);
        }
        if (type === "response.output_text.delta") {
          const delta = data.delta;
          if (typeof delta === "string") {
            content += delta;
            onDelta?.(delta, "content");
          }
        } else if (type === "response.function_call_arguments.delta") {
          const itemId = String(data.item_id || "");
          const delta = typeof data.delta === "string" ? data.delta : "";
          const slot = argBuffers.get(itemId) ?? { name: "", arguments: "", order: order++ };
          slot.arguments += delta;
          argBuffers.set(itemId, slot);
        } else if (type === "response.output_item.added") {
          const item = data.item as JsonObject | undefined;
          if (item?.type === "function_call") {
            const itemId = String((item as JsonObject).id || "");
            argBuffers.set(itemId, { name: String((item as JsonObject).name || ""), arguments: "", order: order++ });
          }
        } else if (type === "response.output_item.done") {
          const item = data.item as JsonObject | undefined;
          if (item?.type === "function_call") {
            const itemId = String((item as JsonObject).id || "");
            const slot = argBuffers.get(itemId);
            if (slot) {
              slot.name = String((item as JsonObject).name || slot.name);
              if (typeof (item as JsonObject).arguments === "string") slot.arguments = String((item as JsonObject).arguments);
            }
          }
        }
      }
    } catch (error) {
      failure = error;
    } finally {
      clearTimeout(timer);
    }
    if (signal?.aborted) throw signal.reason ?? failure ?? new Error("aborted");
    if (!finished) {
      // Same recovery as the other clients: a dropped or stalled stream keeps
      // the text it already produced and lets the runner ask for the rest.
      const declared = failure instanceof Error
        && /model stream error|model returned malformed|model returned invalid|model SSE event exceeds/u.test(failure.message);
      if (declared && !(this.config.model.provider === "opencode-go" && recoverableGoStreamError(failure))) throw failure;
      if (content || argBuffers.size) {
        onNotice?.("模型连接在输出中途中断，已保留已收到的内容并继续");
        return { content, reasoning: "", toolCalls: [], usage, truncated: true, streamEnded: true };
      }
      throw failure ?? new Error("model stream ended before response.completed; partial response was not accepted");
    }
    const toolCalls: ToolCall[] = [...argBuffers.entries()]
      .sort(([, a], [, b]) => a.order - b.order)
      .filter(([, slot]) => slot.name)
      .map(([id, slot]) => ({ id, type: "function" as const, function: { name: slot.name, arguments: slot.arguments || "{}" } }));
    const recovered = recoverTextToolCalls(content);
    const completedCalls = this.codexScope && Array.isArray(finalOutput)
      ? outputItemsToResult(finalOutput).toolCalls : [];
    const allCalls = [...(completedCalls.length ? completedCalls : toolCalls), ...recovered.toolCalls];
    const check = { truncated: incomplete };
    if (!incomplete && !recovered.content.trim() && !allCalls.length) throw new Error("model returned an empty response");
    return saveCodexOutput(this.codexScope, finalOutput, finalizeCompletion(check, recovered.content, "", allCalls, usage));
  }
}
