import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Two complaints from the window itself: 「后台」 read as a hidden process, so
 * nobody knew the list was their own task history; and every surface was the
 * same flat white, so the composer, a task row and the drawer all sat at one
 * height. These cases pin the words and the depth, not a pixel snapshot.
 */
const css = readFileSync(new URL("./creator.css", import.meta.url), "utf8");
const source = readFileSync(new URL("./creator.tsx", import.meta.url), "utf8");

const body = (selector: string): string => {
  const pattern = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s*\\{([^}]*)\\}`, "u");
  const found = pattern.exec(css);
  if (!found) throw new Error(`no rule for ${selector}`);
  return found[1]!;
};

describe("Creator wording", () => {
  const visible = (): string => source.split("\n").filter(line => !/^\s*(\*|\/\/|\/\*)/u.test(line)).join("\n");

  it("calls the queue 任务记录, never a bare 后台", () => {
    // Visible strings only: comments may still explain why the word was dropped.
    expect(visible()).not.toMatch(/后台（/u);
    expect(visible()).not.toContain("后台任务");
    expect(visible()).toContain("任务记录");
  });

  it("keeps one input: the chat, not a second composer that books a task", () => {
    // The window used to offer a task form beside the conversation, and every
    // sentence typed there became a queue entry. That is the interaction this
    // surface deliberately gives up: a task is created by the chat's own
    // schedule call, never by a composer of its own.
    expect(visible()).not.toContain("新建任务");
    expect(visible()).not.toContain('aria-label="创建任务"');
    expect(source).not.toContain("bridge.add(");
    expect(visible()).toContain("新对话");
  });

  it("says out loud that chatting does not create a task", () => {
    expect(source).toContain("普通聊天不会建任务");
    expect(source).toContain("聊天不建任务，说清时间才排期");
    expect(source).toContain("任务只在你明确安排时创建");
    // The examples that do book a task are phrased as a schedule, not a form.
    expect(visible()).toContain("每天 9:00 提醒我");
  });

  it("labels the finished list 已完成 and names the runner plainly", () => {
    expect(source).toContain('["done", "已完成"]');
    expect(source).not.toContain('"结果"');
    expect(source).toContain("执行器正在运行任务");
    expect(source).toContain("执行器待命");
    expect(source).toContain("启动执行器");
  });

  it("keeps stable data-view hooks so rewording cannot break the smoke run", () => {
    for (const view of ["drive", "queue", "policy", "memory"]) {
      expect(source).toContain(`data-view="${view}"`);
    }
    // 执行计划 and 交互记录 merged into the record page: one list, one wording.
    expect(source).not.toContain('data-view="plans"');
    expect(source).not.toContain("交互记录");
  });
});

describe("Creator depth", () => {
  it("defines one elevation scale instead of ad-hoc shadows", () => {
    const root = body(":root");
    for (const token of ["--lift-1", "--lift-2", "--lift-3", "--bevel", "--card-fill"]) {
      expect(root).toContain(token);
    }
    // Three lifts must be strictly ordered, or "higher" stops meaning anything.
    // A blurrier shadow reads as further off the page, so compare the largest
    // blur radius each token uses.
    const blur = (name: string): number => {
      const found = new RegExp(`${name}:\\s*([^;]*);`, "u").exec(root);
      if (!found) throw new Error(`no value for ${name}`);
      const radii = [...found[1]!.matchAll(/(\d+)px/gu)].map(match => Number(match[1]));
      return Math.max(...radii);
    };
    expect(blur("--lift-1")).toBeLessThan(blur("--lift-2"));
    expect(blur("--lift-2")).toBeLessThan(blur("--lift-3"));
    expect(root).toContain("--bevel");
  });

  it("raises the surfaces a person acts on, and the drawer above all of them", () => {
    expect(body(".composer")).toContain("var(--lift-3)");
    for (const surface of [".task", ".quick button", ".worker", ".memory-project"]) {
      expect(body(surface)).toContain("var(--lift-");
    }
    expect(body(".drawer")).toContain("-28px 0 64px");
    // A shadow on a resting control must not be a hover-only affordance.
    expect(body(".side")).toContain("inset -1px 0 0");
    expect(body(".you span")).toContain("linear-gradient");
  });

  it("lays the conversation out the way a chat does", () => {
    // Said on the right as a bubble, answered on the left beside the agent's
    // mark: the person can tell who is talking without reading the words.
    expect(body(".you")).toContain("justify-content: flex-end");
    expect(body(".reply-avatar")).toContain("border-radius: 50%");
    expect(body(".reply")).toContain("display: flex");
    expect(body(".drive-log")).toContain("max-width: 760px");
    // The composer is the one card floating above the thread, and it is the
    // same measure as the thread instead of a full-width dock.
    expect(body(".composer")).toContain("var(--lift-3)");
    expect(body(".drive-composer")).toContain("max-width: 760px");
  });
});
