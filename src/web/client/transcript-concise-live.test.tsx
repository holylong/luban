import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { Transcript, buildTimeline } from "./transcript";
import type { JobStreamRecord, MeshJob } from "./types";

// 极简模式 drops every process row, so the desktop panel used to sit frozen
// while the agent streamed reasoning and ran tools. These cases pin the one
// line that has to keep moving instead.
const job: MeshJob = {
  id: "job-live",
  source: "node-a",
  target: "node-a",
  kind: "agent",
  project_id: "demo",
  workspace: "/tmp/demo",
  instruction: "把构建脚本整理一下",
  title: "整理构建脚本",
  status: "working",
  progress: 40,
  logs: [],
  result: "",
  error: "",
  created_at: 1_700_000_000,
  updated_at: 1_700_000_060,
  done_at: null,
};

const at = (seq: number, event: JobStreamRecord["event"]): JobStreamRecord => ({ seq, at: 1_700_000_000 + seq, event });

const render = (events: JobStreamRecord[], concise = true): string => renderToStaticMarkup(
  <Transcript job={job} events={buildTimeline(job, events)} concise={concise} onCancel={() => {}} onResume={() => {}} />,
);

describe("desktop 极简模式 live line", () => {
  it("shows the reasoning that is streaming instead of a frozen panel", () => {
    const html = render([
      at(1, { kind: "model-call", index: 1 }),
      at(2, { kind: "thinking", text: "先读 package.json\n看看构建脚本在哪" }),
    ]);
    expect(html).toContain("极简模式 · 正在执行");
    // The newest reasoning line, exactly what the terminal's 实时行 shows; the
    // collapsed 思考过程 block itself stays out of the transcript.
    expect(html).toContain("推理中 · 看看构建脚本在哪");
    expect(html).not.toContain("思考过程");
    expect(html).not.toContain("thinking-block");
  });

  it("follows the tool call that replaced the reasoning", () => {
    const html = render([
      at(1, { kind: "model-call", index: 1 }),
      at(2, { kind: "thinking", text: "看看构建脚本在哪" }),
      at(3, { kind: "tool-start", callId: "c1", name: "bash", args: { command: "npm run build" }, summary: "Shell · npm run build" }),
    ]);
    expect(html).toContain("执行工具 · Shell · npm run build");
    // 极简 still hides the tool card itself.
    expect(html).not.toContain("tool-head");
  });

  it("keeps the full record and the tool cards when 极简模式 is off", () => {
    const html = render([
      at(1, { kind: "model-call", index: 1 }),
      at(2, { kind: "thinking", text: "看看构建脚本在哪" }),
      at(3, { kind: "tool-start", callId: "c1", name: "bash", args: { command: "npm run build" }, summary: "Shell · npm run build" }),
    ], false);
    expect(html).toContain("thinking-block");
    expect(html).toContain("tool-head");
    expect(html).not.toContain('class="live"');
  });

  it("drops the live line once the run settles", () => {
    const done: MeshJob = { ...job, status: "done", result: "构建脚本已经整理好。", done_at: 1_700_000_120 };
    const html = renderToStaticMarkup(<Transcript job={done}
      events={buildTimeline(done, [at(1, { kind: "delta", text: "构建脚本已经整理好。" })])}
      concise onCancel={() => {}} onResume={() => {}} />);
    expect(html).not.toContain('class="live"');
    expect(html).not.toContain("极简模式 · 正在执行");
  });

  it("ticks once a second so a quiet model still refreshes its clock", () => {
    const source = readFileSync(new URL("./transcript.tsx", import.meta.url), "utf8");
    // Without the clock the line only changed when an event arrived, which is
    // the complaint: a model thinking for a minute looked like a dead panel.
    expect(source).toMatch(/setInterval\(\(\) => tick\(value => value \+ 1\), 1_000\)/u);
    expect(source).toContain("conciseLiveLine(events)");

    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.runbar \.live \{[^}]*text-overflow: ellipsis/u);
    expect(css).toMatch(/\.runbar \.live \{[^}]*white-space: nowrap/u);
  });
});
