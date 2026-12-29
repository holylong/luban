import type { ChatMessage, ToolDefinition, WorkspacePreset } from "./types.js";

export const PRESET_GUIDANCE: Record<WorkspacePreset, string> = {
  ptc: "Batch independent reads and searches in the same turn. Use summarize_results on their call ids to filter, deduplicate and count matching lines. Report sources, totals and any skipped results.",
  minimal: "Only the available terminal and image tools can be used. Do not request planning, file editor or external tools. Verify your result with the available tools.",
  creator: "You help users create reusable luban skills. For a new skill, inspect list_skills first and put the user-requested skill in .luban/skills/<name>/SKILL.md in this workspace. Include the trigger, expected inputs, instructions, tool requirements and a worked example. Verify it with read_skill. Do not change the user's global configuration or install anything without consent.",
};

/** A deterministic reduction over results already collected by the ordinary
 * tool pipeline. Doesn't run user code or bypass individual tool permissions. */
export function summarizeResults(messages: ChatMessage[]): ToolDefinition {
  return {
    name: "summarize_results", risk: "read", parallelSafe: true,
    description: "Count matching nonempty lines across previous tool results. Returns the top 100 distinct lines with counts and source ids. Optional case-insensitive substring filter.",
    parameters: { type: "object", additionalProperties: false, required: ["ids"], properties: {
      ids: { type: "array", minItems: 1, maxItems: 32, items: { type: "string" } },
      contains: { type: "string" },
    } },
    async execute(args) {
      const ids = new Set(args.ids as string[]);
      const filter = String(args.contains ?? "").toLowerCase();
      const counts = new Map<string, { count: number; sources: Set<string> }>();
      let total = 0;
      for (let i = messages.length - 1; i >= 0 && ids.size; i--) {
        const msg = messages[i]!;
        if (msg.role !== "tool" || !msg.tool_call_id || !ids.delete(msg.tool_call_id)) continue;
        for (const raw of (msg.content ?? "").split("\n")) {
          const line = raw.trim();
          if (!line || !line.toLowerCase().includes(filter)) continue;
          const row = counts.get(line) ?? { count: 0, sources: new Set<string>() };
          row.count++;
          row.sources.add(msg.tool_call_id);
          counts.set(line, row);
          total++;
        }
      }
      const rows = [...counts].sort((a, b) => b[1].count - a[1].count).slice(0, 100)
        .map(([line, value]) => ({ line: line.slice(0, 500), count: value.count, sources: [...value.sources] }));
      return JSON.stringify({ total, distinct: counts.size, missing: [...ids], rows });
    },
  };
}
