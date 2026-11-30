import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentPanel, projectSwitch, workspaceSwitchAction } from "./desktop";
import type { useWorkbench } from "./store";

const node = (workspace: string, projects: Record<string, string>) => ({ workspace, projects });

describe("composer 工作区 switch", () => {
  it("names the folder the project registry holds", () => {
    expect(projectSwitch(node("/w/luban", { luban: "/w/luban", other: "/w/other" }), "other"))
      .toEqual({ kind: "switch-root", path: "/w/other" });
  });

  it("treats a trailing separator as the same folder", () => {
    expect(projectSwitch(node("/w/luban/", { luban: "/w/luban" }), "luban")).toEqual({ kind: "same-root" });
    expect(projectSwitch(node("/w/luban", { luban: "/w/luban/" }), "luban")).toEqual({ kind: "same-root" });
  });

  it("reports a project the registry does not know instead of half switching", () => {
    expect(projectSwitch(node("/w/luban", { luban: "/w/luban" }), "ghost")).toEqual({ kind: "unknown" });
    expect(projectSwitch(undefined, "luban")).toEqual({ kind: "unknown" });
    expect(workspaceSwitchAction({ kind: "unknown" }, true)).toBe("notify");
  });

  it("moves the window onto another root, and relabels when it cannot", () => {
    const target = projectSwitch(node("/w/luban", { other: "/w/other" }), "other");
    expect(workspaceSwitchAction(target, true)).toBe("reload");
    // A browser server multiplexes projects, so there the plain switch is right.
    expect(workspaceSwitchAction(target, false)).toBe("project");
    expect(workspaceSwitchAction({ kind: "same-root" }, true)).toBe("project");
  });

  it("keeps the 工作区 dropdown in the composer", () => {
    const store = {
      node: { ...node("/w/luban", { luban: "/w/luban", other: "/w/other" }), models: [] },
      project: "luban", mode: "edits", connected: true, busy: false,
      approvals: [], questions: [], concise: false, queued: [], events: [], session: undefined, job: undefined,
    } as unknown as ReturnType<typeof useWorkbench>;
    const html = renderToStaticMarkup(<AgentPanel store={store} timeline={[]} />);
    expect(html).toContain("工作区");
    // The selected project name is what the trigger shows before the panel opens.
    expect(html).toContain("luban");
  });
});
