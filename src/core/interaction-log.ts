import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { modelFetch } from "./codex-proxy.js";
import type { LubanConfig } from "./types.js";

/** Metadata only. Streaming chunks can split any token, including unknown
 * credentials and private keys, so never write request or response bodies. */
function logger(config: LubanConfig, attempt: number, transport: string) {
  const requestId = randomUUID();
  return (event: string, fields: Record<string, number> = {}) => {
    try {
      const directory = join(config.home, "logs", "interactions");
      const file = join(directory, `${new Date().toISOString().slice(0, 10)}.jsonl`);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      chmodSync(directory, 0o700);
      const row = { timestamp: new Date().toISOString(), requestId, attempt, transport, event, ...fields };
      appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 });
      chmodSync(file, 0o600);
    } catch { /* Diagnostics must not affect completion. */ }
  };
}

export async function interactionCompletion<T extends { usage: unknown }>(
  config: LubanConfig, transport: string, attempt: number, _request: unknown, complete: () => Promise<T>, _secrets: string[] = [],
): Promise<T> {
  if (!config.interactionLog?.enabled) return complete();
  const write = logger(config, attempt, transport);
  write("request");
  try {
    const result = await complete();
    const usage = result.usage as { input?: number; output?: number } | undefined;
    write("reply", { input: Number(usage?.input) || 0, output: Number(usage?.output) || 0 });
    write("end");
    return result;
  } catch (error) { write("completion_error"); throw error; }
}

export async function interactionFetch(config: LubanConfig, attempt: number, input: string, init: RequestInit): Promise<Response> {
  // A 307/308 can otherwise forward the entire conversation and custom headers.
  const request = { ...init, redirect: "error" as const };
  if (!config.interactionLog?.enabled) return modelFetch(input, request);
  const write = logger(config, attempt, "http");
  write("request");
  let response: Response;
  try { response = await modelFetch(input, request); }
  catch (error) { write("transport_error"); throw error; }
  write("response", { status: response.status });
  if (!response.body) { write("end"); return response; }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) { write("end"); controller.close(); }
        else controller.enqueue(value);
      } catch (error) { write("stream_error"); controller.error(error); }
    },
    async cancel(reason) { write("cancel"); await reader.cancel(reason); },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
