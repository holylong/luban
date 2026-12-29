import { describe, expect, it } from "vitest";
import { webFetchTool } from "./tools.js";
import { summarizeResults } from "./workspace-presets.js";

describe("web chat tools", () => {
  it.each(["http://127.0.0.1/", "http://[::1]/", "http://10.1.2.3/", "https://192.168.1.1/", "http://[::ffff:127.0.0.1]/", "http://169.254.0.1/"])("rejects non-public links (%s) before the HTTP request", async url => {
    await expect(webFetchTool(true).execute({ url }, new AbortController().signal)).rejects.toThrow("公网链接");
  });

  it("filters and counts only the selected results in PTC mode", async () => {
    const tool = summarizeResults([
      { role: "tool", tool_call_id: "a", content: "  Apple\nPear\nApple" },
      { role: "tool", tool_call_id: "b", content: "Apple\nApple pie" },
      { role: "tool", tool_call_id: "c", content: "Apple" },
    ]);
    const result = await tool.execute({ ids: ["a", "a", "b", "gone"], contains: "apple" }, new AbortController().signal);
    expect(JSON.parse(result)).toEqual({ total: 4, distinct: 2, missing: ["gone"], rows: [
      { line: "Apple", count: 3, sources: ["b", "a"] }, { line: "Apple pie", count: 1, sources: ["b"] },
    ] });
  });
});
