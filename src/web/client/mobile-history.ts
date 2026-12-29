import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { api } from "./api";
import { mobileRead } from "./mobile-read";
import type { SessionDetail, SessionSummary } from "./types";
import type { followTranscript } from "./transcript-scroll";

export const PAGE_SIZE = 30;
type Page = SessionDetail & { page: { start: number; total: number } };

/** Legacy nodes ignore limit/before. Use the same visible offsets and whole
 * tool groups locally rather than rendering the entire conversation. */
export function phonePage(detail: SessionDetail, before?: number): Page {
  if (!Array.isArray(detail.messages)) throw new Error("会话记录格式不正确");
  let { page, messages } = detail;
  if (!page) {
    const visible = messages.filter(message => message.role !== "system");
    const end = Math.min(before ?? visible.length, visible.length);
    let start = Math.max(0, end - PAGE_SIZE);
    while (start > 0 && visible[start]?.role === "tool") start--;
    messages = visible.slice(start, end);
    page = { start, total: visible.length };
    if (before === undefined && !messages.some(message => message.role === "user")) {
      for (let index = start - 1; index >= 0; index--) {
        const prior = visible[index]!;
        if (prior.role === "user") { page.prompt = { index, text: prior.content ?? "" }; break; }
      }
    }
  }
  if (!Number.isSafeInteger(page.start) || page.start < 0 || !Number.isSafeInteger(page.total)
    || page.start + messages.length !== (before ?? page.total)
    || (before !== undefined && (!messages.length || before > page.total))) throw new Error("会话已变化，请重新打开");
  return { ...detail, messages, page };
}

/** Only the tail owns the live replay. Replace overlapping rows on refresh,
 * keep already loaded pages and never splice across a gap or a truncation. */
export function joinHistory(older: Page | undefined, tail: Page): Page {
  if (!older || older.id !== tail.id || older.project !== tail.project) return tail;
  // Only a previous tail proves truncation. An older page may have been
  // fetched after another turn was appended, before our next tail poll.
  if (older.page.start + older.messages.length === older.page.total && older.page.total > tail.page.total) return tail;
  const keep = tail.page.start - older.page.start;
  if (keep <= 0 || keep > older.messages.length) return tail;
  const edits = new Map([...(older.edits ?? []), ...(tail.edits ?? [])].map(edit => [edit.id, edit]));
  return { ...tail, page: { ...tail.page, start: older.page.start },
    messages: [...older.messages.slice(0, keep), ...tail.messages], edits: [...edits.values()] };
}

export function useMobileHistory(scope: string | undefined, session: SessionSummary | undefined,
  follower: RefObject<ReturnType<typeof followTranscript> | null>) {
  const id = session?.id, project = session?.project;
  const [detail, setDetail] = useState<Page>();
  const [error, setError] = useState<string>();
  const [olderError, setOlderError] = useState<string>();
  const [loadingOlder, setLoadingOlder] = useState(false);
  const older = useRef<AbortController | undefined>(undefined);
  const restore = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => { restore.current?.(); restore.current = undefined; }, [detail, loadingOlder]);

  useLayoutEffect(() => {
    setDetail(undefined);
    setError(undefined);
    setOlderError(undefined);
    setLoadingOlder(false);
    return () => { older.current?.abort(); older.current = undefined; restore.current = undefined; };
  }, [scope, project, id]);

  useEffect(() => {
    if (!id || project === undefined) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let reading = false;
    const load = async (): Promise<void> => {
      if (reading || document.hidden || controller.signal.aborted) return;
      reading = true;
      clearTimeout(timer);
      let delay = 4000;
      try {
        const page = phonePage(await mobileRead(signal => api.sessionPage(id, project, PAGE_SIZE, undefined, signal), controller.signal));
        if (controller.signal.aborted) return;
        if (page.id !== id || page.project !== project) throw new Error("会话不匹配，请重新打开");
        setDetail(previous => joinHistory(previous, page));
        setError(undefined);
        delay = page.live?.running ? 1000 : 8000;
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        reading = false;
        if (!controller.signal.aborted) timer = setTimeout(load, delay);
      }
    };
    void load();
    document.addEventListener("visibilitychange", load);
    window.addEventListener("online", load);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", load);
      window.removeEventListener("online", load);
    };
  }, [scope, project, id]);

  const loadOlder = async (): Promise<void> => {
    const before = detail?.page.start;
    if (!before || !id || project === undefined || older.current) return;
    const controller = new AbortController();
    older.current = controller;
    setLoadingOlder(true);
    setOlderError(undefined);
    try {
      const page = phonePage(await mobileRead(signal => api.sessionPage(id, project, PAGE_SIZE, before, signal), controller.signal), before);
      if (controller.signal.aborted) return;
      if (page.id !== id || page.project !== project) throw new Error("会话不匹配，请重新打开");
      restore.current = follower.current?.beforePrepend();
      setDetail(current => current && current.page.start === before ? joinHistory(page, current) : current);
    } catch (cause) {
      if (!controller.signal.aborted) setOlderError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (older.current === controller) { older.current = undefined; setLoadingOlder(false); }
    }
  };
  return { sessionDetail: detail, sessionError: error, loadOlder, olderError, loadingOlder };
}
