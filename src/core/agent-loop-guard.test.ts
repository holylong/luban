import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRunner, initialMessages, outputReportsActive } from "./agent.js";
import type { ChatMessage, LubanConfig } from "./types.js";

function config(workspace: string): LubanConfig {
  const model = { id: "test/model", provider: "test", model: "model", name: "model", baseUrl: "", apiKey: "",
    api: "openai" as const, capabilities: { vision: false, thinking: false, tools: true, responses: false } };
  return {
    home: workspace, workspace, project: "test", model, models: [model], maxTokens: 1000,
    temperature: 0, timeoutMs: 5000, maxSteps: 40, backendUrl: "", permissionMode: "allow", modelReconnect: false,
    permissions: { allow: ["bash"], deny: [] },
  };
}

/** A model that runs one bash command round after round, then answers. */
function pollingModel(command: string, rounds: number, seen: ChatMessage[]) {
  let calls = 0;
  return {
    get calls() { return calls; },
    async complete() {
      calls++;
      if (calls <= rounds) {
        return { content: "", reasoning: "", toolCalls: [{ id: `poll-${calls}`, type: "function" as const,
          function: { name: "bash", arguments: JSON.stringify({ command }) } }], usage: { input: 1, output: 1 } };
      }
      seen.length = 0;
      return { content: "全部完成", reasoning: "", toolCalls: [], usage: { input: 1, output: 1 } };
    },
  };
}

describe("loop guard", () => {
  it("reads in-flight work out of any tool result, not just poll tools", () => {
    // The exact answer of the run that got killed: a log grep plus a pid check.
    expect(outputReportsActive("MAP steps=401 known=15182 frac=0.1265\nDOCK request ok=True\n---\nrunning")).toBe(true);
    expect(outputReportsActive("still running (pid 4411)")).toBe(true);
    expect(outputReportsActive("服务运行中，等待 3 分钟")).toBe(true);
    expect(outputReportsActive("build in_progress 43%")).toBe(true);
    // Settled work must keep the ordinary guard: this is what a real loop looks like.
    expect(outputReportsActive("done\n---\ngone")).toBe(false);
    expect(outputReportsActive("OK (1 test)")).toBe(false);
    expect(outputReportsActive("")).toBe(false);
  });

  it("keeps polling a process that is still running instead of killing the run", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "luban-loop-wait-"));
    const seen: ChatMessage[] = [];
    const model = pollingModel("printf 'e2e still running\\n'", 12, seen);
    const runner = new AgentRunner(config(workspace), model);
    try {
      const messages: ChatMessage[] = [...initialMessages(workspace), { role: "user", content: "跑端到端" }];
      const result = await runner.run(messages, "agent", new AbortController().signal, () => undefined, async () => "always");
      // Twelve identical "running" answers used to abort the run at the fifth.
      expect(result.ok).toBe(true);
      expect(model.calls).toBe(13);
      expect(messages.some(message => String(message.content ?? "").includes("[luban runtime] Still in flight"))).toBe(true);
      expect(messages.some(message => String(message.content ?? "").includes("repeated tool-call loop"))).toBe(false);
    } finally { runner.close(); }
  }, 20_000);

  it("still stops a genuine loop whose repeated answer says nothing is running", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "luban-loop-stuck-"));
    const seen: ChatMessage[] = [];
    const model = pollingModel("printf 'done\\n---\\ngone\\n'", 12, seen);
    const runner = new AgentRunner(config(workspace), model);
    try {
      const messages: ChatMessage[] = [...initialMessages(workspace), { role: "user", content: "看日志" }];
      const result = await runner.run(messages, "agent", new AbortController().signal, () => undefined, async () => "always");
      expect(result.ok).toBe(false);
      expect(result.stopReason).toBe("loop");
      expect(messages.some(message => String(message.content ?? "").includes("not executed; repeated tool-call loop"))).toBe(true);
    } finally { runner.close(); }
  }, 20_000);
});
