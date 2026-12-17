import type { ChatMessage, ToolDefinition } from "./types.js";

export const GOAL_COMMAND = /^\/goal(?:\s|$)/u;
export const GOAL_USAGE = "用法：/goal <目标和验收条件> · /goal 继续本会话中未完成的目标";
export const GOAL_TOOL = "finish_goal";
export const GOAL_INSTRUCTIONS = [
  "Goal mode is active. Keep working on the /goal request across tool calls. Treat later user input as steering.",
  "Check the result against the user's acceptance criteria with concrete evidence. Finish any remaining plan steps.",
  "Resolve failed checks and record each successful rerun with record_verification. Call finish_goal by itself with status completed and the verified result when the goal is met.",
  "If progress requires user input, use ask_user when available. If genuinely blocked, call finish_goal by itself with status blocked and explain what is required to proceed.",
  "A plain text reply is a progress update and does not finish goal mode.",
].join("\n");

export const GOAL_REMINDER = "[luban runtime] Progress noted. Continue with the next tool, or call finish_goal alone with the verified outcome or a concrete blocker.";

export function goalRequest(messages: ChatMessage[]): ChatMessage | undefined {
  let resuming = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "tool" && message.name === GOAL_TOOL && message.content?.startsWith("Goal completed: ")) return;
    if (message.role !== "user") continue;
    if (!message.content || !GOAL_COMMAND.test(message.content)) {
      if (!resuming) return;
      continue;
    }
    if (message.content.slice("/goal".length).trim()) return message;
    resuming = true;
  }
}

export function finishGoalTool(): ToolDefinition {
  return {
    name: GOAL_TOOL,
    description: "Finish goal mode. Provide the verified outcome or the blocker in a user-facing summary. Call this tool on its own.",
    risk: "read",
    parameters: {
      type: "object", additionalProperties: false, required: ["status", "summary"],
      properties: {
        status: { type: "string", enum: ["completed", "blocked"] },
        summary: { type: "string", minLength: 1, maxLength: 8000 },
      },
    },
    async execute(args) {
      const summary = String(args.summary).trim();
      if (!summary) throw new Error("A goal outcome summary is required");
      return `Goal ${args.status}: ${summary}`;
    },
  };
}
