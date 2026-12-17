import { afterEach, describe, expect, it, vi } from "vitest";
import { createLiveEventBatch, mergeEvents } from "./job-events";
import type { JobStreamRecord } from "./types";

function record(seq: number, text = String(seq)): JobStreamRecord {
  return { seq, at: seq, event: { kind: "delta", text } };
}

afterEach(() => { vi.useRealTimers(); });

describe("job event updates", () => {
  it("appends ordered suffixes without changing the previous snapshot", () => {
    const history = [record(1), record(2)];
    const events = mergeEvents(history, [record(4), record(5)]);
    expect(events).toEqual([...history, record(4), record(5)]);
    expect(events[0]).toBe(history[0]);
    expect(history).toHaveLength(2);
    expect(mergeEvents(events, [])).toBe(events);
  });

  it("sorts replays, fills gaps and gives the latest copy of a sequence precedence", () => {
    const events = mergeEvents([record(1), record(4)], [record(4, "corrected"), record(3), record(2), record(3, "last")]);
    expect(events).toEqual([record(1), record(2), record(3, "last"), record(4, "corrected")]);
    expect(mergeEvents([], [record(2), record(1), record(1)])).toEqual([record(1), record(2)]);
  });

  it("batches continuous output on a fixed deadline and flushes at boundaries", () => {
    vi.useFakeTimers();
    const publish = vi.fn();
    const batch = createLiveEventBatch(() => "a", publish);
    batch.push("a", { ...record(1), event: { kind: "thinking", text: "checking" } });
    vi.advanceTimersByTime(20);
    batch.push("a", record(2));
    expect(publish).not.toHaveBeenCalled();
    vi.advanceTimersByTime(4);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]![0].map((row: JobStreamRecord) => row.seq)).toEqual([1, 2]);
    const tool: JobStreamRecord = { ...record(4), event: { kind: "tool-start", callId: "c", name: "read_file", args: {}, summary: "a" } };
    batch.push("a", record(3));
    batch.push("a", tool);
    expect(publish).toHaveBeenLastCalledWith([record(3), tool]);
    batch.push("a", record(5));
    batch.flush();
    expect(publish).toHaveBeenLastCalledWith([record(5)]);
    vi.runAllTimers();
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it("discards pending output on job switches and stream teardown", () => {
    vi.useFakeTimers();
    let id = "a";
    const publish = vi.fn();
    const batch = createLiveEventBatch(() => id, publish);
    batch.push("a", record(1));
    id = "b";
    vi.runAllTimers();
    expect(publish).not.toHaveBeenCalled();
    batch.push("b", record(2));
    id = "c";
    batch.push("c", record(3));
    batch.push("b", record(4));
    vi.runAllTimers();
    expect(publish).toHaveBeenCalledWith([record(3)]);
    batch.push("c", record(5));
    batch.clear();
    vi.runAllTimers();
    expect(publish).toHaveBeenCalledTimes(1);
  });
});
