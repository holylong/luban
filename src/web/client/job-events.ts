import type { JobStreamRecord } from "./types";

/** Both live streams and replay requests feed the same ordered event list. */
export function mergeEvents(existing: JobStreamRecord[], incoming: JobStreamRecord[]): JobStreamRecord[] {
  if (!incoming.length) return existing;
  // Nearly every update is a strictly newer suffix. Only a replay, overlap
  // or out-of-order delivery needs to rebuild the sequence index.
  const last = existing.at(-1)?.seq ?? -Infinity;
  if (incoming.every((record, i) => record.seq > (i ? incoming[i - 1]!.seq : last))) {
    return existing.concat(incoming);
  }
  const bySeq = new Map(existing.map(record => [record.seq, record]));
  for (const record of incoming) bySeq.set(record.seq, record);
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq);
}

/** Coalesce text bursts without delaying tool, input, error or completion
 * boundaries. Keep every record and sequence number for replay and progress. */
export function createLiveEventBatch(selected: () => string | undefined, publish: (batch: JobStreamRecord[]) => void) {
  let owner: string | undefined;
  let pending: JobStreamRecord[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    pending = [];
    owner = undefined;
  };
  const flush = () => {
    const batch = pending;
    const id = owner;
    clear();
    if (batch.length && id === selected()) publish(batch);
  };
  const push = (id: string, record: JobStreamRecord) => {
    if (id !== selected()) return;
    if (owner !== id) { clear(); owner = id; }
    pending.push(record);
    const kind = record.event.kind;
    if (kind !== "delta" && kind !== "thinking") flush();
    else timer ??= setTimeout(flush, 24);
  };
  return { push, flush, clear };
}
