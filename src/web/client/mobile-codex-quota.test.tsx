import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MobileCodexQuotaStatus, MobileCodexResetCards } from "./mobile-codex-quota";
import { MobileWorkspaces } from "./mobile-workspaces";

it("shows selectable cards and distinguishes zero from an unknown count", () => {
  const render = (quota: React.ComponentProps<typeof MobileCodexResetCards>["quota"]) =>
    renderToStaticMarkup(<MobileCodexResetCards quota={quota} onReset={() => {}} />);
  const html = render({ windows: [], availableResetCredits: 2, credits: [{ id: "a", title: "卡 A" }, { id: "b", title: "卡 B" }] });
  for (const text of ["可用重置卡 2 张", "选择重置卡", "卡 A", "卡 B", "使用重置卡"]) expect(html).toContain(text);
  expect(render({ windows: [], availableResetCredits: 0 })).not.toContain("使用重置卡");
  expect(render({ windows: [] })).toContain("未返回重置卡数量");
});

it("shows card expiry to the local minute", () => {
  const expiresAt = new Date(2026, 11, 12, 14, 37, 52).getTime() / 1000;
  const card = { id: "a", title: "卡 A", expiresAt };
  for (const credits of [[card], [card, { id: "b", title: "卡 B" }]]) {
    const html = renderToStaticMarkup(<MobileCodexResetCards quota={{ windows: [], credits }} onReset={() => {}} />);
    expect(html).toContain("14:37 到期");
  }
});

it("keeps device workspaces folded by default", () => {
  const html = renderToStaticMarkup(<MobileWorkspaces online selectedProject="demo" onOpen={() => {}} onAdd={() => {}} />);
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("demo");
  expect(html).not.toContain("新建工作区");
});

it("shows each quota window, including exhausted quotas and reset times", () => {
  const html = renderToStaticMarkup(<MobileCodexQuotaStatus quota={{ windows: [
    { id: "short", label: "5 小时", remaining: 0, resetsAt: 1800000000 },
    { id: "long", label: "每周", remaining: 72.5 },
  ] }} />);
  for (const text of ["5 小时", "每周", "剩余 0.0%", "剩余 72.5%", "重置"]) expect(html).toContain(text);
});

it("distinguishes loading, unavailable quotas and errors", () => {
  expect(renderToStaticMarkup(<MobileCodexQuotaStatus />)).toContain("正在读取");
  expect(renderToStaticMarkup(<MobileCodexQuotaStatus quota={{ windows: [] }} />)).toContain("未返回");
  expect(renderToStaticMarkup(<MobileCodexQuotaStatus quota={{ windows: [], error: "登录失效", hint: "请在电脑重新登录" }} />)).toContain("请在电脑重新登录");
});
