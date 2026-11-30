import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { folderLabel, PetToggle, ProjectSwitcher, workspaceMenuEntries } from "./desktop";
import type { WorkbenchStore } from "./store";

function store(overrides: Partial<WorkbenchStore> = {}): WorkbenchStore {
  return {
    project: "luban",
    node: { version: "2.0.6", projects: { luban: "/home/me/luban", other: "/home/me/other" } },
    setProject: vi.fn(),
    ...overrides,
  } as unknown as WorkbenchStore;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("desktop project switcher", () => {
  it("replaces the pinned dropdown with a folder picker in desktop mode", () => {
    const openWorkspace = vi.fn().mockResolvedValue({ path: "/home/me/other" });
    vi.stubGlobal("window", { lubanDesktop: { openWorkspace } });

    const html = renderToStaticMarkup(<ProjectSwitcher store={store()} />);

    // The desktop backend serves exactly one root, so a project dropdown would
    // silently do nothing; the button is the only control that really switches.
    expect(html).not.toContain("<select");
    expect(html).toContain("/home/me/luban");
    expect(openWorkspace).not.toHaveBeenCalled();
  });

  it("names the open folder instead of repeating the instruction", () => {
    vi.stubGlobal("window", { lubanDesktop: { openWorkspace: vi.fn() } });
    const html = renderToStaticMarkup(<ProjectSwitcher store={store()} />);
    // The button doubles as the current-project label: 打开文件夹… is a prompt
    // that stops being useful once a folder is already open.
    expect(html).toContain(">luban<");
    expect(html).not.toContain("打开文件夹…");
    expect(html).toContain("当前项目 luban");
    expect(html).toContain('aria-haspopup="menu"');
  });

  it("keeps the prompt when no folder is open yet", () => {
    vi.stubGlobal("window", { lubanDesktop: { openWorkspace: vi.fn() } });
    const html = renderToStaticMarkup(<ProjectSwitcher store={store({ project: "", node: { version: "2.0.6", projects: {} } })} />);
    expect(html).toContain("打开文件夹…");
    expect(html).not.toContain("desktop-open-workspace-name\">luban");
  });

  it("lists the folder picker and the new workspace in one dropdown", () => {
    // Both entries hand the app a root to open, so they belong to the same menu
    // instead of one of them sitting next to it as a separate button.
    const entries = workspaceMenuEntries({ openWorkspace: vi.fn(), createWorkspace: vi.fn(), openWorkspaceWindow: vi.fn() } as never);
    expect(entries.map(entry => entry.label)).toEqual(["打开文件夹…", "新建工作区…", "在新窗口打开…"]);
    expect(entries[0]?.hint).toBe("Ctrl+O");
  });

  it("omits entries the installed desktop build cannot perform", () => {
    expect(workspaceMenuEntries({ openWorkspace: vi.fn() } as never).map(entry => entry.action)).toEqual(["open"]);
    expect(workspaceMenuEntries(undefined).map(entry => entry.label)).toEqual(["打开文件夹…"]);
  });

  it("keeps the dropdown closed until the project button is pressed", () => {
    const openWorkspace = vi.fn();
    vi.stubGlobal("window", { lubanDesktop: { openWorkspace, createWorkspace: vi.fn(), openWorkspaceWindow: vi.fn() } });
    const html = renderToStaticMarkup(<ProjectSwitcher store={store()} />);
    // Closed markup must not carry the items, or a click would be meaningless.
    expect(html).not.toContain("新建工作区…");
    expect(html).toContain('aria-expanded="false"');
    expect(openWorkspace).not.toHaveBeenCalled();
  });

  it("keeps the project dropdown for the browser workbench", () => {
    vi.stubGlobal("window", {});

    const html = renderToStaticMarkup(<ProjectSwitcher store={store()} />);

    expect(html).toContain('id="desktop-project"');
    expect(html).toContain('aria-label="项目"');
    expect(html).not.toContain("打开文件夹");
    expect(html).not.toContain("disabled");
    // The trigger names the current project; the list itself only exists once
    // the trigger is pressed (a closed picker must not render its rows).
    expect(html).toContain("luban · /home/me/luban");
    expect(html).toContain('aria-expanded="false"');
  });

  it("falls back to the dropdown when a desktop bridge has no picker", () => {
    vi.stubGlobal("window", { lubanDesktop: { listFiles: vi.fn() } });

    const html = renderToStaticMarkup(<ProjectSwitcher store={store()} />);

    expect(html).toContain('id="desktop-project"');
    expect(html).not.toContain("打开文件夹");
  });
});

describe("folder name label", () => {
  it("takes the last segment of posix, windows and trailing-slash paths", () => {
    expect(folderLabel("/home/me/luban")).toBe("luban");
    expect(folderLabel("/home/me/luban/")).toBe("luban");
    expect(folderLabel("C:\\Users\\me\\cooler")).toBe("cooler");
    expect(folderLabel("/")).toBe("");
    expect(folderLabel(undefined)).toBe("");
  });
});

describe("desktop Creator overlay switch", () => {
  it("offers a hide control while the overlay is on screen", () => {
    vi.stubGlobal("window", { lubanDesktop: { togglePet: vi.fn().mockResolvedValue(false), petVisible: vi.fn() } });
    const html = renderToStaticMarkup(<PetToggle />);
    expect(html).toContain("Creator");
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("显示 Creator 悬浮窗");
  });

  it("stays out of the browser workbench, which has no overlay", () => {
    vi.stubGlobal("window", {});
    expect(renderToStaticMarkup(<PetToggle />)).toBe("");
  });
});
