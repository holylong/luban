import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, beforeEach } from "vitest";
import { WorkbenchBoundary, WorkbenchCrash } from "./error-boundary";
import { clearRendererErrors, describeCause, recordRendererError, rendererErrors } from "./renderer-errors";
import { SessionView } from "./preview";
import type { SessionDetail } from "./types";

// A blank window with only the native menu was the symptom; the cure is that a
// throw anywhere in the tree now lands on this panel, and that the panel is what
// the desktop supervisor sees (so it does not rebuild away the explanation).
describe("renderer crash reporting", () => {
  beforeEach(() => clearRendererErrors());

  it("names what was thrown, whatever shape it arrived in", () => {
    expect(describeCause(new TypeError("x is not a function"))).toBe("TypeError: x is not a function");
    expect(describeCause("plain string")).toBe("plain string");
    expect(describeCause({ message: "api says no" })).toBe("api says no");
    expect(describeCause(undefined)).toBe("unknown error");
  });

  it("keeps a bounded newest-first log and survives a missing bridge", () => {
    for (let i = 0; i < 12; i += 1) recordRendererError(new Error(`boom ${i}`));
    const kept = rendererErrors();
    expect(kept.length).toBe(8);
    expect(kept[0]?.text).toBe("Error: boom 11");
  });

  it("turns a thrown child into a readable panel instead of an empty root", () => {
    const state = WorkbenchBoundary.getDerivedStateFromError(new Error("Cannot read properties of undefined (reading 'filter')"));
    expect(state.failure?.text).toBe("Error: Cannot read properties of undefined (reading 'filter')");
    const html = renderToStaticMarkup(
      <WorkbenchCrash failure={{ text: state.failure!.text, stack: "at Transcript\n  at SessionView" }} onRetry={() => {}} onReload={() => {}} onCopy={() => {}} />,
    );
    expect(html).toContain("workbench-crash");
    expect(html).toContain("界面渲染出错");
    expect(html).toContain("Cannot read properties of undefined");
    expect(html).toContain("重试渲染");
    expect(html).toContain("重新加载");
    expect(html).toContain("at Transcript");
  });

  it("reports the component stack once, when the boundary catches", () => {
    const boundary = new WorkbenchBoundary({ children: null });
    const states: unknown[] = [];
    (boundary as unknown as { setState: (next: unknown) => void }).setState = next => { states.push(next); };
    boundary.componentDidCatch(new Error("tool row exploded"), { componentStack: "at ToolCard\n  at Transcript" } as React.ErrorInfo);
    expect(rendererErrors()[0]?.text).toBe("Error: tool row exploded");
    expect(rendererErrors()[0]?.stack).toContain("at ToolCard");
    expect(states.length).toBe(1);
  });
});

// The concrete throw that unmounts everything: a session payload whose messages
// are missing (a half-written file, an older node). One undefined .filter used
// to blank the whole window.
it("renders a saved session that arrived without messages", () => {
  const session = {
    id: "20261130120000-abc123", title: "空会话", project: "demo", workspace: "/tmp/demo",
    model: "test/model", mode: "agent", updatedAt: "2026-11-30T03:00:00.000Z", createdAt: "2026-11-30T02:00:00.000Z",
  } as unknown as SessionDetail;
  const html = renderToStaticMarkup(<SessionView session={session} />);
  expect(html).toContain("空会话");
  expect(html).toContain("0 条消息");
});
