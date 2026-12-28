import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DesktopSessionHistory } from "./desktop";
import { DesktopTurn, TRANSCRIPT_BATCH } from "./transcript-rows";
import { Transcript } from "./transcript";
import type { MeshJob, SessionDetail } from "./types";

const session: SessionDetail = {
  id: "20261029114448-uh6fok",
  title: "使用 CMake 为项目打安装包",
  project: "HolyWatermarkRemover",
  workspace: "/tmp/project",
  model: "test/model",
  mode: "agent",
  updatedAt: "2026-10-30T00:55:15.822Z",
  createdAt: "2026-10-29T11:44:48.000Z",
  messages: [
    { role: "system", content: "harness prompt" },
    { role: "user", content: "帮我打一个安装包" },
    { role: "assistant", content: "已经生成 CPack 配置" },
  ],
  edits: [{ id: "call-1", name: "edit_file", preview: "+++ b/CMakeLists.txt\n+install(TARGETS app)" }],
};

describe("desktop agent session panel", () => {
  it("mounts the tail, keeping absolute restart keys and the full history available outside desktop", () => {
    const length = TRANSCRIPT_BATCH + 5;
    const saved = { ...session, messages: [session.messages[0]!, ...Array.from({ length }, (_, i) => ({ role: "user", content: `Q-${i}` }))] };
    const panel = <DesktopSessionHistory session={saved} />;
    const tail = renderToStaticMarkup(<DesktopTurn.Provider value="">{panel}</DesktopTurn.Provider>);
    expect(tail.match(/class="session-msg"/gu)).toHaveLength(TRANSCRIPT_BATCH);
    expect(tail).toContain(`已带上此前 ${length} 条消息`);
    expect(tail).toContain("查看更早的消息（还有 5 条）");
    expect(tail).not.toContain('data-user-turn="1"');
    expect(tail).toContain('data-user-turn="6"');
    const jumped = renderToStaticMarkup(<DesktopTurn.Provider value="2">{panel}</DesktopTurn.Provider>);
    expect(jumped).toContain('data-user-turn="2"');
    expect(jumped).toContain(`data-user-turn="${length}"`);
    expect(jumped).not.toContain('data-user-turn="1"');
    const full = renderToStaticMarkup(panel);
    expect(full).toContain('data-user-turn="1"');
    expect(full).not.toContain("查看更早的消息");
  });

  it("can navigate to the opening question of a long live replay", () => {
    const events = Array.from({ length: TRANSCRIPT_BATCH + 3 }, (_, i) => ({ kind: "user" as const, id: `r${i}`, text: `Q${i}`, at: 1 }));
    const render = (turn: string) => renderToStaticMarkup(<DesktopTurn.Provider value={turn}>
      <Transcript job={{ id: "run", status: "working" } as MeshJob} events={events} onCancel={() => {}} onResume={() => {}} />
    </DesktopTurn.Provider>);
    const tail = render("");
    expect(tail).toContain("查看更早的执行记录（还有 3 条）");
    expect(tail).not.toContain('data-user-turn="live-r0"');
    expect(render("live-r0")).toContain('data-user-turn="live-r0"');
  });

  it("renders the saved transcript where the composer can continue it", () => {
    const html = renderToStaticMarkup(<DesktopSessionHistory session={session} />);
    expect(html).toContain("使用 CMake 为项目打安装包");
    expect(html).toContain("已经生成 CPack 配置");
    expect(html).toContain("编辑记录");
    // Two non-system messages are carried into the continuation.
    expect(html).toContain("已带上此前 2 条消息");
  });
});
