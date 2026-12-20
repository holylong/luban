import { describe, expect, it } from "vitest";
import { desktopRequest, TurnProgress } from "./drive-progress";

const tool = (id: string, command: string) => ({ type: "tool" as const, id, name: "bash", label: "private", args: { command } });
const result = (id: string, ok = true) => ({ type: "tool-result" as const, id, name: "bash", ok, elapsedMs: 1, preview: "private" });

describe("local Creator activity", () => {
  it("recognizes direct requests without opening a desktop for advice, negation or reminders", () => {
    for (const text of ["帮我整理一下桌面", "请把桌面上的截图移到图片文件夹", "整理桌面上的截图到一个文件夹", "帮我整理桌面，不要删除文件", "Sort my desktop"]) {
      expect(desktopRequest(text), text).toBe(true);
    }
    for (const text of ["不要整理桌面", "不用帮我整理桌面", "怎么整理桌面", "比如说帮我整理一下桌面", "提醒我整理桌面", "整理桌面壁纸", "帮我整理下载目录", "整理远程桌面", "How to organize my desktop?"]) {
      expect(desktopRequest(text), text).toBe(false);
    }
  });
  it("keeps private inputs out and distinguishes attempts, permission, changes and verification", () => {
    const turn = new TurnProgress("整理桌面");
    expect(turn.update({ type: "thinking", text: "private" })).toBe(false);
    expect(turn.update({ type: "text", text: "private" })).toBe(false);
    turn.update(tool("1", "Get-ChildItem -Path private"));
    turn.update(result("1"));
    turn.update(tool("2", "Move-Item private Documents"));
    turn.update({ type: "approval", id: "a", args: {}, label: "private", tool: "bash", reason: "private" });
    expect(turn.view).toMatchObject({ state: "waiting", phase: "整理桌面文件", passed: 1 });
    turn.update({ type: "approval-settled", id: "a", allow: true, reason: "private" });
    expect(turn.view).toMatchObject({ state: "working", passed: 1 });
    turn.update(result("2"));
    turn.update(tool("3", "dir private"));
    turn.update(result("3"));
    expect(turn.view).toMatchObject({ phase: "核对文件", state: "returned", passed: 3, trail: ["查看桌面", "整理桌面文件", "核对文件"] });
    expect(JSON.stringify(turn.view)).not.toContain("private");
  });
  it("counts out-of-order results only once and does not infer changes after denial", () => {
    const turn = new TurnProgress("整理桌面");
    turn.update(tool("1", "mv file dir"));
    turn.update(tool("2", "ls"));
    turn.update(result("2"));
    expect(turn.view).toMatchObject({ state: "working", phase: "整理桌面文件", passed: 1 });
    turn.update(result("1", false));
    expect(turn.update(result("1"))).toBe(false);
    expect(turn.view).toMatchObject({ state: "failed", failed: 1, passed: 1 });
    turn.update(tool("3", "ls"));
    expect(turn.view.phase).toBe("查看桌面");
    turn.update({ type: "exit" });
    expect(turn.view.state).toBe("interrupted");
  });
});
