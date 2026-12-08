import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRunner, initialMessages } from "./agent.js";
import type { AgentEvent, ChatMessage, LubanConfig } from "./types.js";

function config(workspace: string): LubanConfig {
  const model = { id: "test/model", provider: "test", model: "model", name: "model", baseUrl: "", apiKey: "" };
  return {
    home: workspace, workspace, project: "test", model, models: [model], maxTokens: 1000,
    temperature: 0, timeoutMs: 1000, maxSteps: 10, backendUrl: "", permissionMode: "ask",
  };
}

/**
 * A run that reads one 4 KB file per step. That is enough to put the request
 * back over the context ceiling every step, so the run compacts again and again
 * - the steady state the notices have to survive.
 *
 * Argument paths differ per call: identical calls would trip the repeated
 * tool-loop guard long before the interesting bit.
 */
function readingClient(): { client: { complete: () => Promise<{ content: string; toolCalls: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>; usage: { input: number; output: number } }> }; calls: () => number; stopAfter: (steps: number) => void } {
  let calls = 0;
  let limit = Number.POSITIVE_INFINITY;
  return {
    calls: () => calls,
    stopAfter: (steps) => { limit = calls + steps; },
    client: {
      async complete() {
        calls += 1;
        if (calls > limit) return { content: "done", toolCalls: [], usage: { input: 1, output: 1 } };
        return {
          content: "",
          toolCalls: [{ id: `r${calls}`, type: "function" as const, function: { name: "read_file", arguments: `{"path":"f${calls}.txt"}` } }],
          usage: { input: 1, output: 1 },
        };
      },
    },
  };
}

function runnerFor(workspace: string, client: unknown): AgentRunner {
  const runnerConfig = config(workspace);
  // The window has to leave room for the system prompt plus the default tool
  // schemas: at 8 K the budget was already gone before the first request, so the
  // run reported a context error instead of compacting.
  runnerConfig.contextWindow = 24_576;
  runnerConfig.contextReserve = 1_024;
  runnerConfig.semanticCompaction = false;
  const runner = new AgentRunner(runnerConfig, client as never);
  runner.tools.set("read_file", { name: "read_file", description: "r", risk: "read", parameters: {}, async execute() { return "x".repeat(12_000); } });
  return runner;
}

const notices = (events: AgentEvent[]): string[] =>
  events.flatMap((event) => event.type === "status" && !event.progress ? [event.text] : []);
const liveLabels = (events: AgentEvent[]): string[] =>
  events.flatMap((event) => event.type === "status" && event.progress ? [event.text] : []);

describe("compaction notices", () => {
  it("does not reserve luban's unsent max_tokens or invoke compaction for a fitting Codex request", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "luban-codex-reserve-"));
    const settings = config(workspace);
    settings.model.api = "codex";
    settings.maxTokens = 64_000;
    settings.contextWindow = 128_000;
    settings.contextReserve = 16_384;
    settings.semanticCompaction = true;
    let calls = 0;
    const runner = new AgentRunner(settings, {
      async complete(messages: ChatMessage[]) {
        calls++;
        expect(messages.some(message => String(message.content).startsWith("retained " + "x".repeat(100)))).toBe(true);
        return { content: "done", toolCalls: [], usage: { input: 1, output: 1 } };
      },
    });
    try {
      const result = await runner.run([
        ...initialMessages(workspace), { role: "user", content: "retained " + "x".repeat(180_000) },
        { role: "assistant", content: "previous answer" }, { role: "user", content: "continue" },
      ], "agent", new AbortController().signal, () => undefined, async () => "once");
      expect(result.ok).toBe(true);
      expect(result.metrics?.compactions).toBe(0);
      expect(calls).toBe(1);
    } finally { runner.close(); }
  });

  it("uses the provider output cap when reserving context for a long task", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "luban-output-reserve-"));
    const runnerConfig = config(workspace);
    // The provider's own limit, not luban's 128 K client ceiling: reserving the
    // ceiling here would compact a request that fits inside 32 K of output room.
    runnerConfig.model.capabilities = { maxOutputTokens: 32_000 };
    runnerConfig.maxTokens = 64_000;
    runnerConfig.contextWindow = 128_000;
    runnerConfig.contextReserve = 16_384;
    runnerConfig.maxHistoryMessages = 500;
    runnerConfig.semanticCompaction = true;
    let calls = 0;
    const runner = new AgentRunner(runnerConfig, {
      async complete(messages: ChatMessage[]) {
        calls += 1;
        expect(messages.some((message) => String(message.content).startsWith("old " + "x".repeat(100)))).toBe(true);
        return { content: "done", toolCalls: [], usage: { input: 1, output: 1 } };
      },
    });
    try {
      const result = await runner.run([
        ...initialMessages(workspace),
        { role: "user", content: "old " + "x".repeat(210_000) },
        { role: "assistant", content: "prior result" },
        { role: "user", content: "continue" },
      ], "agent", new AbortController().signal, () => undefined, async () => "once");
      expect(result.ok).toBe(true);
      expect(calls).toBe(1);
      expect(result.modelCalls).toBe(1);
    } finally { runner.close(); }
  });

  it("announces a run's first drop once and keeps later totals on the working line", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "luban-compaction-"));
    const source = readingClient();
    source.stopAfter(6);
    const runner = runnerFor(workspace, source.client);
    const events: AgentEvent[] = [];
    const result = await runner.run(
      [...initialMessages(workspace), { role: "user", content: "work" }],
      "agent", new AbortController().signal, (event) => events.push(event), async () => "once",
    );

    expect(result.ok).toBe(true);
    // One durable line for the whole run, not one per step.
    const first = notices(events).filter((text) => text.startsWith("Compacted"));
    expect(first).toHaveLength(1);
    expect(first[0]).toMatch(/^Compacted \d+ older messages$/u);
    // Later drops still reach the working line, with a running total.
    const live = liveLabels(events).filter((text) => text.startsWith("Compacted"));
    expect(live.length).toBeGreaterThan(1);
    expect(Number(live.at(-1)!.match(/\d+/u)![0])).toBeGreaterThan(Number(first[0]!.match(/\d+/u)![0]));
    runner.close();
  }, 30_000);

  it("keeps every user turn in the transcript and compacts only the request", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "luban-compaction-transcript-"));
    const source = readingClient();
    const requests: ChatMessage[][] = [];
    const client = {
      async complete(messages: ChatMessage[]) {
        requests.push(messages.map((message) => ({ ...message })));
        return source.client.complete();
      },
    };
    const runner = runnerFor(workspace, client);
    const messages: ChatMessage[] = [...initialMessages(workspace), { role: "user", content: "第一个问题" }];
    source.stopAfter(6);
    const first = await runner.run(messages, "agent", new AbortController().signal, () => undefined, async () => "once");
    expect(first.ok).toBe(true);
    // The request was compacted: a summary carries the dropped exchanges.
    const sent = requests.at(-1)!;
    expect(sent.length).toBeLessThan(first.messages.length);
    expect(sent.some((message) => String(message.content).startsWith("[luban context summary]"))).toBe(true);
    // The session kept the conversation itself, question included.
    expect(first.messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual(["第一个问题"]);

    source.stopAfter(4);
    messages.push({ role: "user", content: "第二个问题" });
    const second = await runner.run(messages, "agent", new AbortController().signal, () => undefined, async () => "once");
    // Scrolling back after a compaction still reaches every question asked.
    expect(second.messages.filter((message) => message.role === "user").map((message) => message.content))
      .toEqual(["第一个问题", "第二个问题"]);
    runner.close();
  }, 30_000);

  it("records a fresh notice for a later turn that compacts again", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "luban-compaction-turn-"));
    const source = readingClient();
    const runner = runnerFor(workspace, source.client);
    const messages: ChatMessage[] = [...initialMessages(workspace), { role: "user", content: "work" }];
    const turn = async (): Promise<string[]> => {
      const events: AgentEvent[] = [];
      await runner.run(messages, "agent", new AbortController().signal, (event) => events.push(event), async () => "once");
      return notices(events).filter((text) => text.startsWith("Compacted"));
    };

    source.stopAfter(4);
    const opened = await turn();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/^Compacted \d+ older messages$/u);
    messages.push({ role: "user", content: "继续" });
    // A second user turn starts a new run, so its compaction is news again
    // rather than another step of the first one, and its total is higher
    // because the transcript kept growing in between.
    source.stopAfter(4);
    const second = await turn();
    expect(second).toHaveLength(1);
    expect(Number(second[0]!.match(/\d+/u)![0])).toBeGreaterThan(Number(opened[0]!.match(/\d+/u)![0]));
    runner.close();
  }, 30_000);
});
