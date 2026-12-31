import { describe, expect, it } from "vitest";
import { continuationForPrompt, mobilePromptTarget, mobileTaskMode } from "./mobile-continue";
import type { MeshJob, SessionSummary } from "./types";

describe("mobileTaskMode", () => {
  it("uses only an advertised phone profile and preserves explicit choices and restricted sessions", () => {
    const shared = { personal_permission: "allow" as const };
    expect(mobileTaskMode("personal")).toBe("agent");
    expect(mobileTaskMode("personal", {})).toBe("agent");
    expect(mobileTaskMode("personal", { ...shared, desktop_permissions: {} as NonNullable<import("./types").NodeInfo["desktop_permissions"]> })).toBe("agent");
    for (const personal_permission of ["allow", "edits", "ask"] as const) {
      expect(mobileTaskMode("personal", { personal_permission }, { mode: "agent" })).toBe("personal");
    }
    for (const mode of ["edits", "read", "agent"] as const) expect(mobileTaskMode(mode, shared)).toBe(mode);
    expect(mobileTaskMode("personal", shared, { mode: "read" })).toBe("read");
    expect(mobileTaskMode("personal", shared, { mode: "agent" }, { mode: "agent", webMode: "chat" })).toBe("chat");
    expect(mobileTaskMode("personal", shared, undefined, { mode: "ask" })).toBe("read");
  });
});

describe("mobilePromptTarget", () => {
  it("steers the selected working job even before it has saved a session id", () => {
    expect(mobilePromptTarget({ id: "just-sent", status: "working" })).toEqual({ kind: "steer", jobId: "just-sent" });
  });

  it("does not send to a different daemon that only sees the job file", () => {
    const job = { id: "same-file", status: "working" as const };
    expect(mobilePromptTarget({ ...job, accepts_input: false }).kind).toBe("wait");
    expect(mobilePromptTarget({ ...job, accepts_input: true })).toEqual({ kind: "steer", jobId: job.id });
  });

  it("targets the owner of a reopened live conversation, never an unrelated job or terminal", () => {
    const live = { running: true, events: [] };
    expect(mobilePromptTarget(undefined, { ...live, jobId: "owner" })).toEqual({ kind: "steer", jobId: "owner" });
    expect(mobilePromptTarget(undefined, live).kind).toBe("wait");
    expect(mobilePromptTarget(undefined, { ...live, running: false, jobId: "old" }).kind).toBe("submit");
  });

  it("does not start another job during startup, and restores normal sending after execution", () => {
    for (const status of ["queued", "pending"] as const) {
      expect(mobilePromptTarget({ id: "job", status }).kind).toBe("wait");
    }
    for (const status of ["done", "paused", "failed", "cancelled"] as const) {
      expect(mobilePromptTarget({ id: "job", status }).kind).toBe("submit");
    }
    expect(mobilePromptTarget().kind).toBe("submit");
  });
});

const session = (id: string, title: string): SessionSummary => ({
  id, title, project: "luban", workspace: "/tmp/w", model: "m", mode: "edits",
  updatedAt: "2026-11-10T13:00:00.000Z", createdAt: "2026-11-10T13:00:00.000Z", messages: 4, edits: 0,
});

const job = (fields: Partial<MeshJob>): MeshJob => ({
  id: "job-1", source: "local", target: "node", kind: "task", project_id: "luban", workspace: "/tmp/w",
  instruction: "看看构建", title: "看看构建", status: "done", progress: 100, logs: [], result: "", error: "",
  created_at: 1, updated_at: 1, done_at: 2, ...fields,
});

describe("continuationForPrompt", () => {
  it("appends the next instruction to the session the reader opened", () => {
    expect(continuationForPrompt({ picked: session("s1", "修复构建"), sessions: [] })).toMatchObject({ id: "s1", title: "修复构建" });
  });

  it("keeps a follow-up in the session the job on screen belongs to", () => {
    const running = job({ session_id: "s1" });
    expect(continuationForPrompt({ job: running, sessions: [session("s1", "修复构建")] })).toMatchObject({ id: "s1", title: "修复构建" });
  });

  it("starts a new conversation only when no session is in play", () => {
    expect(continuationForPrompt({ job: job({}), sessions: [session("s1", "修复构建")] })).toBeUndefined();
    expect(continuationForPrompt({ sessions: [session("s1", "修复构建")] })).toBeUndefined();
  });

  it("names a session the list has not refreshed to yet after the job title", () => {
    expect(continuationForPrompt({ job: job({ session_id: "fresh" }), sessions: [] })).toMatchObject({ id: "fresh", title: "看看构建" });
  });

  it("carries the job's project so the node can find the saved conversation", () => {
    expect(continuationForPrompt({ job: job({ session_id: "s1", project_id: "other" }), sessions: [] }))
      .toMatchObject({ id: "s1", project: "other" });
  });

  // The phone can be pointed at another workspace than the session it opened.
  // Inheriting the phone's project ran the follow-up in the wrong directory
  // while appending it to the conversation on screen.
  it("carries the opened session's own project, not the phone's workspace", () => {
    expect(continuationForPrompt({ picked: session("s1", "别的项目"), sessions: [] }))
      .toMatchObject({ id: "s1", project: "luban" });
    expect(continuationForPrompt({ picked: { id: "s1", title: "t" }, sessions: [] })).not.toHaveProperty("project");
  });
});
