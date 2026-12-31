import type { SessionDetail, SessionSummary } from "./types";
import type { WebJobMode } from "../../core/types";

/** Older tasks all defaulted to agent. Restore restricted profiles, not a
 * stale default that masks current, explicitly reviewed personal settings. */
export function restoredTaskMode(saved?: string, sessionMode?: SessionDetail["mode"]) {
  return saved === "chat" ? "chat" : saved === "read" || sessionMode === "ask" ? "read" : undefined;
}

export function taskMode(chosen: WebJobMode | undefined, personal: boolean): WebJobMode {
  if (!personal && chosen === "personal") return "agent";
  return chosen ?? (personal ? "personal" : "agent");
}

/** A selection owns one reader. A CLI save changes the session, not any job
 * or SSE sequence. Polling the picker should only download a changed transcript. */
export function sessionReader(project: string, id: string,
  read: (id: string, project: string, signal: AbortSignal) => Promise<SessionDetail>,
  publish: (detail: SessionDetail, first: boolean) => void, failed: (error: unknown) => void) {
  let current: SessionSummary | undefined;
  let request: AbortController | undefined;
  let stopped = false;
  const refresh = async (list?: SessionSummary[]) => {
    if (stopped || request) return;
    if (list) {
      const row = list.find(item => item.project === project && item.id === id);
      if (!row || (current && row.updatedAt < current.updatedAt)) return;
      if (current && row.updatedAt === current.updatedAt && Boolean(row.running) === current.running
        && row.title === current.title && row.messages === current.messages && row.edits === current.edits) return;
    }
    const controller = new AbortController();
    request = controller;
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const detail = await read(id, project, controller.signal);
      if (stopped || controller.signal.aborted) return;
      if (detail.id !== id || detail.project !== project) throw new Error("会话与当前工作区不匹配");
      if (current && detail.updatedAt < current.updatedAt) return;
      // The picker counts non-system rows. Workbench snapshots preserve system
      // slots for absolute restart indices, so array length alone won't match.
      const messages = detail.messages.reduce((n, message) => n + Number(message.role !== "system"), 0);
      publish(detail, !current);
      current = { ...detail, messages, edits: detail.edits?.length ?? 0, running: Boolean(detail.live?.running) };
    } catch (error) {
      // Never erase a usable transcript on a failed background refresh. The
      // next summary poll retries even if the list itself hasn't changed.
      if (!stopped && !current) failed(error);
    } finally {
      clearTimeout(timer);
      request = undefined;
    }
  };
  return { refresh, stop() { stopped = true; request?.abort(); } };
}

export function sameSessions(current: SessionSummary[], next: SessionSummary[]): boolean {
  return current.length === next.length && next.every((row, index) => {
    const old = current[index]!;
    return old.id === row.id && old.project === row.project && old.updatedAt === row.updatedAt && old.running === row.running
      && old.title === row.title && old.messages === row.messages && old.edits === row.edits && old.model === row.model
      && old.mode === row.mode && old.workspace === row.workspace && old.createdAt === row.createdAt;
  });
}
