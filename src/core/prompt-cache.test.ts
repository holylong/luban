import { describe, expect, it } from "vitest";
import { PLAN_MARKER, VERIFICATION_MARKER, planTools, planVerificationStatus } from "./plan.js";
import { splitPrompt } from "./wire.js";
import type { ChatMessage, ToolDefinition } from "./types.js";

const signal = new AbortController().signal;

function tool(messages: ChatMessage[], name: string): ToolDefinition {
  const found = planTools(messages).find((item) => item.name === name);
  if (!found) throw new Error(`${name} missing`);
  return found;
}

function checks(messages: ChatMessage[]): string[] {
  return messages.filter((message) => String(message.content).startsWith(VERIFICATION_MARKER)).map((message) => String(message.content));
}

/** Exactly what openai.ts serializes: one system block, the transcript, then the volatile records. */
function requestBody(messages: ChatMessage[]): string {
  const { head, conversation, runtime } = splitPrompt(messages);
  const wire = [
    ...(head ? [{ role: "system", content: head }] : []),
    ...conversation.map((message) => ({ role: message.role, content: message.content })),
    ...runtime.map((content) => ({ role: "user", content })),
  ];
  return JSON.stringify(wire);
}

function sharedPrefixRatio(previous: string, next: string): number {
  let index = 0;
  while (index < previous.length && index < next.length && previous[index] === next[index]) index += 1;
  return index / next.length;
}

describe("prompt cache", () => {
  it("keeps only the newest check records in the transcript", async () => {
    const messages: ChatMessage[] = [{ role: "system", content: "rules" }, { role: "user", content: "work" }];
    await tool(messages, "update_plan").execute({
      plan: [{ step: "read the version", status: "completed" }, { step: "bump it", status: "in_progress" }],
    }, signal);
    for (let index = 0; index < 12; index += 1) {
      await tool(messages, "record_verification").execute({
        command: `npm test ${index}`, status: "passed", output: `run ${index} `.repeat(40),
      }, signal);
    }
    const kept = checks(messages);
    expect(kept).toHaveLength(5);
    expect(kept.at(-1)).toContain("npm test 11");
    expect(kept.join("\n")).not.toContain("npm test 6");
    // The evidence for the plan survives pruning.
    expect(planVerificationStatus(messages).verified).toBe(true);
    expect(messages.filter((message) => String(message.content).startsWith(PLAN_MARKER))).toHaveLength(1);
  });

  it("caps the volatile tail of a transcript saved before this pruning", () => {
    const messages: ChatMessage[] = [{ role: "system", content: "rules" }, { role: "user", content: "work" }];
    messages.push({ role: "system", content: `${PLAN_MARKER}\n${JSON.stringify({ explanation: "", plan: [{ step: "one", status: "in_progress" }] })}` });
    for (let index = 0; index < 19; index += 1) {
      messages.push({
        role: "system",
        content: `${VERIFICATION_MARKER}\n${JSON.stringify({ id: String(index), command: `npm test ${index}`, status: "passed", output: "x".repeat(500) })}`,
      });
    }
    messages.push({ role: "assistant", content: "done" });
    const { runtime } = splitPrompt(messages);
    const tail = runtime.join("\n\n");
    expect(tail.length).toBeLessThanOrEqual(2_000);
    expect(tail).toContain(PLAN_MARKER);
    expect(tail).toContain("npm test 18");
    expect(tail).not.toContain("npm test 0 ");
  });

  it("keeps consecutive tool rounds on one cacheable prefix", async () => {
    const messages: ChatMessage[] = [{ role: "system", content: "rules" }, { role: "user", content: "fix the cache" }];
    for (let index = 0; index < 30; index += 1) {
      messages.push({ role: index % 2 ? "assistant" : "user", content: `turn ${index} `.repeat(40) });
    }
    await tool(messages, "update_plan").execute({ plan: [{ step: "measure", status: "in_progress" }] }, signal);
    const ratios: number[] = [];
    const fresh: number[] = [];
    for (let step = 0; step < 12; step += 1) {
      const before = requestBody(messages);
      messages.push(
        { role: "assistant", content: "", tool_calls: [{ id: `c${step}`, type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: `c${step}`, content: "observation ".repeat(60) },
      );
      await tool(messages, "record_verification").execute({
        command: `npm run build ${step}`, status: "passed", output: "ok",
      }, signal);
      const after = requestBody(messages);
      ratios.push(sharedPrefixRatio(before, after));
      fresh.push(after.length - Math.round(sharedPrefixRatio(before, after) * after.length));
    }
    // The previous request must stay a prefix of the next one, so the provider
    // reads the whole transcript from cache instead of re-ingesting it.
    for (const ratio of ratios) expect(ratio).toBeGreaterThan(0.8);
    // What is re-read every round is bounded by the new message plus the capped
    // tail; with every check record retained this grows past 8 KB by step 12.
    expect(Math.max(...fresh)).toBeLessThan(4_000);
    // Bounded by the one new message plus the capped tail, not by history.
    expect(fresh.at(-1)!).toBeLessThan(fresh[0]! + 2_000);
  });
});
