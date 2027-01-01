import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { Transcript } from "./transcript";
import { Approvals } from "./inspector";
import { PermissionButton, PersonalPermissions } from "./desktop-permissions";
import type { WorkbenchStore } from "./store";
import type { MeshJob, TimelineItem } from "./types";

// Guard the agent column's layout contract. Pixel geometry needs a browser, but
// the two things the column got wrong are visible in the source: an avatar that
// owned a 36px column of its own, and tables squeezed instead of scrolled.
const transcript = readFileSync(new URL("./transcript.tsx", import.meta.url), "utf8");
const markdown = readFileSync(new URL("./markdown.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
const desktop = readFileSync(new URL("./desktop.css", import.meta.url), "utf8");

const job = { id: "job-1", status: "done", instruction: "看看这个", events: [] } as unknown as MeshJob;

describe("agent column layout", () => {
  it("shows the actual scope of model consent once, without ordinary tool trust controls", () => {
    const notice = "本进程在此工作区访问 https://models.example/v1";
    const approvals = [{ id: "1", job_id: "j", risk: "network", created_at: 0, once_only: true,
      tool: "model_consent", description: notice, args: { notice } }];
    const html = renderToStaticMarkup(<Approvals store={{ approvals } as WorkbenchStore} />);
    expect(html).toContain("同意本进程在此工作区使用");
    expect(html.split(notice)).toHaveLength(2);
    expect(html).not.toMatch(/允许一次|全部放行|本任务内允许/u);
    expect(html).toContain("拒绝");
    expect(html).not.toContain("同意并记住");
    const local = { approvals: [{ ...approvals[0], can_remember_model: true }] } as WorkbenchStore;
    expect(renderToStaticMarkup(<Approvals store={local} />)).toContain("同意并记住此工作区的地址");
  });

  it("shows the proposed task directory and access, never ordinary tool trust", () => {
    const request = { id: "2", job_id: "j", risk: "read", created_at: 0, once_only: true,
      tool: "read_file", description: "外部文件", args: { path: "../demo/file.txt" } };
    const render = (approval: object) => renderToStaticMarkup(<Approvals store={{ approvals: [approval] } as WorkbenchStore} />);
    expect(render(request)).not.toContain("本任务内允许");
    const html = render({ ...request, task_directory: { path: "/projects/demo", access: "read" } });
    expect(html).toContain("本任务内允许读取此目录及子目录");
    expect(html).toContain("/projects/demo");
    expect(html).toContain("允许一次");
    expect(html).not.toMatch(/放行普通工具|写入此目录|执行命令/u);
  });

  it("shows the effective outside policy only on the private Desktop and disables unsupported choices", () => {
    const render = (store: WorkbenchStore) => renderToStaticMarkup(<PersonalPermissions store={store} />);
    expect(render({ node: {} } as WorkbenchStore)).toBe("");
    const settings = { mode: "ask", outside: "files", legacy_outside: true, shell_review: false,
      sandbox_off: false, remembered_model: true, allow_all_commands: false } as const;
    const store = { node: { desktop_permissions: settings, model_id: "demo" } } as WorkbenchStore;
    const html = render(store);
    expect(html).toContain("<h3>默认设置</h3>");
    const dock = renderToStaticMarkup(<PermissionButton store={store} />);
    expect(dock).toContain("默认设置 · 修改前确认");
    expect(dock).toMatch(/<dialog[^>]+aria-label="默认设置"/u);
    expect(html).toContain("旧 allow_outside_workspace");
    expect(html).toContain('aria-pressed="true">仅文件');
    expect(html).toContain('disabled="">仅命令');
    expect(html).toContain('disabled="">文件和命令');
    expect(html).toContain("撤销此工作区的模型地址授权");
    expect(html).not.toContain("允许所有命令");
    expect(html).not.toContain("全局授权原生 Codex");
    const global = (reviewed: boolean) => render({ node: { desktop_permissions: {
      ...settings, mode_reviewed: reviewed, share_with_phone: reviewed, trust_codex: true,
    } } } as WorkbenchStore);
    expect(global(false)).toContain('disabled="">共享普通工具权限');
    expect(global(true)).toContain('aria-pressed="true">共享普通工具权限');
    expect(global(true)).toContain('aria-pressed="true">全局授权原生 Codex');
    expect(global(true)).toContain("https://chatgpt.com/backend-api/codex");
    const commands = (allow_all_commands: boolean) => render({ node: { desktop_permissions: {
      ...settings, mode: "allow", outside: "both", shell_review: true, allow_all_commands,
    } } } as WorkbenchStore);
    expect(commands(false)).toContain('aria-pressed="false">允许所有命令');
    expect(commands(false)).toContain("删除数据和重启");
    expect(commands(true)).toContain('aria-pressed="true">允许所有命令');
    expect(commands(true)).toContain('aria-pressed="false">恢复命令检查');
    expect(commands(true)).toContain("使用默认设置的任务已允许所有命令");
  });

  it("offers phone command sharing separately from ordinary sharing and shows the revocation path", () => {
    const render = (desktop: boolean, shared: boolean, full: boolean) => renderToStaticMarkup(<PersonalPermissions store={{
      node: { desktop_permissions: { mode: "allow", mode_reviewed: true, allow_all_commands: desktop,
        share_with_phone: shared, phone_allow_all_commands: full } },
    } as WorkbenchStore} />);
    expect(render(false, true, false)).toContain('disabled="">允许手机执行所有命令');
    const ordinary = render(true, true, false);
    expect(ordinary).toContain('aria-pressed="true">共享普通工具权限');
    expect(ordinary).toContain('aria-pressed="false">允许手机执行所有命令');
    const enabled = render(true, true, true);
    expect(enabled).toContain('aria-pressed="true">允许手机执行所有命令');
    expect(enabled).toContain('aria-pressed="false">共享普通工具权限');
    expect(enabled).toContain("所有配对手机");
    expect(enabled).toContain("恢复手机命令检查");
    expect(render(true, false, false)).toContain('aria-pressed="true">不共享');
  });

  it("puts the avatar in the name row instead of its own left column", () => {
    const html = renderToStaticMarkup(
      <Transcript job={job} events={[{ id: "e1", kind: "user", text: "问题", at: 1 } as unknown as TimelineItem]} onCancel={() => {}} onResume={() => {}} />,
    );
    // <div class="head"><div class="avatar user">Y</div><span>你</span>…
    expect(html).toMatch(/<div class="head"><div class="avatar user">Y<\/div>/u);
    expect(transcript).not.toContain('<Avatar kind="user" />\n          <div>');
    // A grid with an empty avatar column is what left the gutter in the first place.
    expect(css).not.toMatch(/\.msg\s*\{[^}]*grid-template-columns:\s*26px/u);
    expect(css).toMatch(/\.avatar\s*\{[^}]*width:\s*20px/u);
  });

  it("keeps every block on the message's left edge", () => {
    for (const selector of [".note", ".thinking-block", ".tool", ".result", ".runbar"]) {
      const rule = new RegExp(`\\${selector}\\s*\\{[^}]*\\}`, "u").exec(css)?.[0] ?? "";
      expect(rule).not.toMatch(/margin:[^;]*\b3[0-9]px/u);
    }
    // The saved transcript used to pad itself back out, leaving one column at
    // 27px and the live messages at 15px.
    expect(desktop).toContain(".desktop-agent .session-body { padding: 0 0 16px; }");
    expect(desktop).toContain(".desktop-agent .banner { padding: 6px 0; }");
  });

  it("keeps the computer-control and 极简 switches visible while compacting the status pills", () => {
    // The desktop agent column is narrow, so it hides status labels but must not
    // hide the only UI that can authorize computer control for this backend, nor
    // the 极简模式 switch the user reaches for mid-run.
    expect(desktop).toMatch(/\.desktop-agent \.top \.pills > :not\(\.computer-toggle\):not\(\.concise-toggle\)\s*\{\s*display:\s*none;\s*\}/u);
    expect(desktop).not.toMatch(/\.desktop-agent \.top \.pills\s*\{\s*display:\s*none;/u);
  });

  it("makes transcript links selectable from the first character without removing keyboard focus", () => {
    const links = ":is(.desktop-agent .thread, .ch-messages) .md a";
    expect(desktop).toContain(`${links} { -webkit-user-drag: none; user-select: text; }`);
    expect(desktop).toContain(`${links}:active { display: contents; }`);
    expect(desktop).toMatch(/\.desktop-agent \.thread ::selection\s*\{[^}]*background: var\(--blue\)/u);
  });

  it("scrolls a table instead of collapsing its cells", () => {
    expect(markdown).toContain('<div className="md-table"');
    expect(css).toMatch(/\.md-table\s*\{[^}]*overflow-x:\s*auto/u);
    // Cells keep a readable minimum width; the table overflows the wrapper, which
    // scrolls, instead of every column collapsing to a few characters.
    expect(css).toMatch(/\.md-table th, \.md-table td\s*\{[^}]*min-width:\s*96px/u);
    expect(css).toMatch(/\.md-table table\s*\{[^}]*width:\s*100%/u);
  });
});
