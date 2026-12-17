import { expect, it } from "vitest";
import { joinHistory, phonePage } from "./mobile-history";
import type { SessionDetail } from "./types";

function transcript(total: number): SessionDetail {
  return { id: "s", project: "p", messages: Array.from({ length: total }, (_, index) =>
    ({ role: "user", content: String(index) })) } as SessionDetail;
}

it("pages older daemons locally without splitting a tool batch or counting system messages", () => {
  const detail = transcript(33);
  detail.messages[0].role = "system";
  detail.messages[2].role = "assistant";
  detail.messages[3].role = "tool";
  const tail = phonePage(detail);
  expect(tail.page).toEqual({ start: 1, total: 32 });
  expect(tail.messages[0].role).toBe("assistant");
  expect(joinHistory(phonePage(detail, 1), tail).messages).toEqual(detail.messages.slice(1));
  expect(() => phonePage(detail, 34)).toThrow(/已变化/);
});

it("keeps loaded history across a moving tail while replacing stale live events and results", () => {
  const tail = phonePage(transcript(68));
  const older = phonePage(transcript(69), tail.page.start);
  older.edits = [{ id: "a", name: "edit_file", preview: "old" }];
  tail.live = { running: true, events: [] };
  const joined = joinHistory(older, tail);
  expect(joined.page).toEqual({ start: 8, total: 68 });
  expect(joined.live?.running).toBe(true);
  const next = phonePage(transcript(70));
  next.messages[0].content = "new";
  next.edits = [{ id: "b", name: "edit_file", preview: "new" }];
  const merged = joinHistory(joined, next);
  expect(merged.page).toEqual({ start: 8, total: 70 });
  expect(merged.messages).toEqual([...transcript(40).messages.slice(8), ...next.messages]);
  expect(merged.edits).toEqual([...older.edits, ...next.edits]);
  expect(merged.live).toBeUndefined();
});

it("never stitches truncated, unrelated or noncontiguous pages together", () => {
  const old = phonePage(transcript(50));
  for (const tail of [phonePage(transcript(47)), phonePage(transcript(81)),
    { ...phonePage(transcript(55)), project: "elsewhere" }, { ...phonePage(transcript(55)), id: "other" }]) {
    expect(joinHistory(old, tail)).toBe(tail);
  }
  expect(() => phonePage({ ...old, page: { start: 5, total: 50 } }, 30)).toThrow(/已变化/);
});
