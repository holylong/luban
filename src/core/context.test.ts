import { describe, expect, it } from "vitest";
import { CompactedContext, compactForRequest, compactMessages, estimateMessagesTokens } from "./context.js";
import { PLAN_MARKER } from "./plan.js";
import { responsesInput } from "./responses.js";
import type { ChatMessage } from "./types.js";

describe("context management", () => {
  it("keeps the original goal with its images before newer steering during compaction", () => {
    const goal: ChatMessage = { role: "user", content: "/goal compare screenshots", images: [{ path: "a.png", mime: "image/png" }] };
    const steer: ChatMessage = { role: "user", content: "Use only the second design" };
    const messages = [goal, ...Array.from({ length: 50 }, (): ChatMessage => ({ role: "assistant", content: "progress ".repeat(70) })), steer];
    const ordinary = compactForRequest(messages, 4000, 12);
    expect(new CompactedContext(messages, ordinary.messages).extend(messages, 4000, goal)).toBeUndefined();
    const result = compactForRequest(messages, 4000, 12, goal);
    expect(result.messages.filter(item => item.role === "user")).toEqual([goal, steer]);
    expect(result.messages).toContain(goal);
    expect(estimateMessagesTokens(result.messages)).toBeLessThanOrEqual(2400);
  });

  it("extends the compacted Codex input prefix with new exchanges and the current plan", async () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "rules" },
      { role: "system", content: `${PLAN_MARKER}\nold plan` },
      ...Array.from({ length: 12 }, (_, i): ChatMessage => ({ role: "user", content: `${i} ${"x".repeat(1000)}` })),
      { role: "assistant", content: "working" },
    ];
    const compacted = compactForRequest(messages, 3000);
    expect(compacted.removed).toBeGreaterThan(0);
    const context = new CompactedContext(messages, compacted.messages);
    const next = [...messages, { role: "user", content: "new request" } satisfies ChatMessage];
    next[1] = { role: "system", content: `${PLAN_MARKER}\nnew plan` };
    const extended = context.extend(next, 2400);
    expect(extended).toBeDefined();
    const before = await responsesInput(compacted.messages);
    const after = await responsesInput(extended!);
    expect(after.instructions).toBe(before.instructions);
    expect(after.input.slice(0, -2)).toEqual(before.input.slice(0, -1));
    expect(JSON.stringify(after.input.slice(-2))).toContain("new plan");
    expect(JSON.stringify(after.input.slice(-2))).toContain("new request");
    expect(context.extend(next, 10)).toBeUndefined();
    expect(context.extend(next.filter((_, index) => index !== 2), 2400)).toBeUndefined();
  });

  it("does not summarize small tool rounds just because the retained-tail limit is reached", () => {
    let messages: ChatMessage[] = [{ role: "system", content: "rules" }, { role: "user", content: "work" }];
    for (let index = 0; index < 50; index++) {
      messages.push({ role: "assistant", content: "", tool_calls: [{ id: String(index), type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: String(index), content: "small observation".repeat(40) });
      const result = compactForRequest(messages, 229_376, 60);
      expect(result.messages).toBe(messages);
      messages = result.messages;
    }
    expect(messages).toHaveLength(102);
  });

  it("leaves headroom after token pressure and retains complete tool batches", () => {
    const messages: ChatMessage[] = [{ role: "system", content: "rules" }, { role: "user", content: "work" }];
    for (let index = 0; index < 10; index++) {
      messages.push({ role: "assistant", content: "", tool_calls: [{ id: String(index), type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: String(index), content: "x".repeat(2000) });
    }
    const result = compactForRequest(messages, 6000, 60);
    expect(result.removed).toBeGreaterThan(0);
    expect(estimateMessagesTokens(result.messages)).toBeLessThanOrEqual(3600);
    const calls = new Set(result.messages.flatMap(message => message.tool_calls?.map(call => call.id) ?? []));
    expect(result.messages.filter(message => message.role === "tool").every(message => calls.has(message.tool_call_id!))).toBe(true);
    expect(compactForRequest(result.messages, 6000, 60).messages).toBe(result.messages);
  });
  it("summarizes old observations while preserving system instructions and the latest turn", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "important workspace rules" },
      { role: "user", content: "old request " + "x".repeat(5_000) },
      { role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", name: "read_file", tool_call_id: "1", content: "old output " + "y".repeat(5_000) },
      { role: "assistant", content: "old answer" },
      { role: "user", content: "latest request" },
      { role: "assistant", content: "latest answer" },
    ];
    const result = compactMessages(messages, 800);
    expect(result.removed).toBeGreaterThan(0);
    expect(result.messages[0]?.content).toBe("important workspace rules");
    expect(result.messages.some((message) => String(message.content).startsWith("[luban context summary]"))).toBe(true);
    expect(result.messages.at(-2)?.content).toBe("latest request");
    expect(result.messages.at(-1)?.content).toBe("latest answer");
    expect(estimateMessagesTokens(result.messages)).toBeLessThan(estimateMessagesTokens(messages));
  });

  it("compacts a chatty history even when its text still fits the token budget", () => {
    const messages: ChatMessage[] = [{ role: "system", content: "rules" }];
    for (let index = 0; index < 60; index += 1) {
      messages.push({ role: "user", content: `request ${index}` }, { role: "assistant", content: `answer ${index}` });
    }
    const result = compactMessages(messages, 100_000, 40);
    expect(result.removed).toBeGreaterThan(0);
    expect(result.messages.length).toBeLessThanOrEqual(40);
    expect(result.messages.at(-2)?.content).toBe("request 59");
    expect(result.messages.at(-1)?.content).toBe("answer 59");
    expect(result.messages.some((message) => String(message.content).startsWith("[luban context summary]"))).toBe(true);
  });
  it("reuses one compacted prefix across consecutive requests instead of rewriting it every call", () => {
    const messages: ChatMessage[] = [{ role: "system", content: "rules" }];
    for (let index = 0; index < 60; index += 1) {
      messages.push({ role: "user", content: `request ${index}` },
        { role: "assistant", content: "", tool_calls: [{ id: `c${index}`, type: "function", function: { name: "read_file", arguments: `{"path":"file-${index}.ts"}` } }] },
        { role: "tool", tool_call_id: `c${index}`, content: `observation ${index} ` + "x".repeat(1200) });
    }
    const wire = (request: ChatMessage[]) => request
      .map((message) => `${message.role}:${String(message.content)}:${JSON.stringify(message.tool_calls ?? [])}`).join("\n");
    let previous = "";
    let shared = 0;
    let calls = 0;
    for (let index = 141; index <= messages.length; index += 1) {
      const text = wire(compactMessages(messages.slice(0, index), 16_000).messages);
      if (!previous || text === previous) { previous = text; continue; }
      let common = 0;
      const max = Math.min(previous.length, text.length);
      while (common < max && previous[common] === text[common]) common += 1;
      shared += common / previous.length;
      calls += 1;
      previous = text;
    }
    expect(calls).toBeGreaterThan(30);
    // Dropping one exchange per call kept ~0.05 here: the window, the summary and
    // every kept message moved on every request, so the provider cache only ever
    // matched the system prompt.
    expect(shared / calls).toBeGreaterThan(0.8);
  });
});
