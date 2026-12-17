import { api } from "./api";
import type { MeshJob } from "./types";

/** Mobile links can go silent when leaving Wi-Fi. Bound reads, never retry a
 * mutation, and propagate a navigation abort even on older Android WebViews. */
export async function mobileRead<T>(read: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (parent?.aborted) throw new DOMException("Aborted", "AbortError");
  parent?.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(cancel, 30_000);
  try {
    const value = await read(controller.signal);
    if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
    return value;
  } catch (error) {
    if (controller.signal.aborted && !parent?.aborted) throw new Error("读取超时，请检查手机与电脑的连接");
    throw error;
  } finally {
    clearTimeout(timeout);
    parent?.removeEventListener("abort", cancel);
  }
}

/** Independent, non-overlapping reads. A failed refresh leaves existing rows on screen. */
export function pollMobileList<T>(interval: number, read: (signal: AbortSignal) => Promise<T[]>,
  publish: (rows: T[]) => void, report: (error?: string) => void): () => void {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let reading = false;
  const poll = async (): Promise<void> => {
    if (document.hidden || reading || controller.signal.aborted) return;
    reading = true;
    clearTimeout(timer);
    try {
      const rows = await mobileRead(read, controller.signal);
      if (controller.signal.aborted) return;
      if (!Array.isArray(rows)) throw new Error("列表响应格式不正确");
      publish(rows);
      report(undefined);
    } catch (error) {
      if (!controller.signal.aborted) report(error instanceof Error ? error.message : String(error));
    } finally {
      reading = false;
      if (!controller.signal.aborted) timer = setTimeout(poll, interval);
    }
  };
  void poll();
  document.addEventListener("visibilitychange", poll);
  window.addEventListener("online", poll);
  return () => {
    controller.abort();
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", poll);
    window.removeEventListener("online", poll);
  };
}

/** SSE can skip frames when a phone wakes. Only the authoritative HTTP replay
 * advances the cursor; polling, focus and reconnect share one in-flight read. */
export class MobileJobReader {
  private current?: { node: string | null; id: string; since: number; controller: AbortController; reading?: Promise<MeshJob | undefined> };

  reset(): void {
    this.current?.controller.abort();
    this.current = undefined;
  }

  read(node: string | null, id: string): Promise<MeshJob | undefined> {
    if (this.current?.node !== node || this.current.id !== id) {
      this.reset();
      this.current = { node, id, since: 0, controller: new AbortController() };
    }
    const state = this.current;
    if (state.reading) return state.reading;
    state.reading = mobileRead(signal => api.mobileJob(id, state.since, signal), state.controller.signal)
      .then(detail => {
        if (state !== this.current) return;
        if (detail.id !== id) throw new Error("任务不匹配，请重新打开");
        if (Number.isSafeInteger(detail.event_next)) state.since = detail.event_next!;
        return detail;
      }).catch(error => {
        if (!state.controller.signal.aborted) throw error;
        return undefined;
      }).finally(() => { state.reading = undefined; });
    return state.reading;
  }
}
