import type { LubanConfig } from "./types.js";
import { OpenAiClient } from "./openai.js";
import { AnthropicClient } from "./anthropic.js";
import { ResponsesClient } from "./responses.js";
import { CodexBackendClient, type CompletionClient } from "./codex-backend.js";
import { isZenFreeModel, OpenCodeZenClient } from "./opencode-zen.js";
import { canContactModel, modelDisclosure } from "./model-consent.js";

export type ModelClient = CompletionClient;

function transport(config: LubanConfig): ModelClient {
  if (isZenFreeModel(config.model)) return new OpenCodeZenClient(config);
  switch (config.model.api) {
    case "codex": return new CodexBackendClient(config);
    case "anthropic": return new AnthropicClient(config);
    case "responses": return new ResponsesClient(config);
    default: return new OpenAiClient(config);
  }
}

/** Guard every call, including unattended titles, compaction and work reports. */
export function modelClientFor(config: LubanConfig): ModelClient {
  // Keep the transport and guard on the same immutable destination even if a
  // picker later replaces config.model while a request is pending.
  const model = { ...config.model, headers: { ...config.model.headers } };
  const settings = { ...config, model };
  const client = transport(settings);
  return {
    async complete(...args) {
      if (config.model.baseUrl !== model.baseUrl || config.model.provider !== model.provider || config.model.api !== model.api
          || config.workspace !== settings.workspace || config.home !== settings.home) throw new Error("模型或工作区已变更，请重新确认。");
      if (!canContactModel(settings, model)) throw new Error(`未确认模型地址。${modelDisclosure(model)}`);
      return client.complete(...args);
    },
  };
}
