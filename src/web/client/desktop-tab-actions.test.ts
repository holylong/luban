import { expect, it, vi } from "vitest";
import { confirmTabClose, tabAfterClose, tabsToClose, type CloseTabAction } from "./desktop-tab-actions";

const docs = ["a", "b", "c", "d"].map(path => ({ path, saved: "", content: path === "c" ? "draft" : "", revision: "0" }));
const paths = (action: CloseTabAction, anchor = "b") => tabsToClose(docs, anchor, action).map(item => item.path);

it("uses the right-clicked tab as the anchor, not the active tab", () => {
  expect(paths("close")).toEqual(["b"]);
  expect(paths("left")).toEqual(["a"]);
  expect(paths("right")).toEqual(["c", "d"]);
  expect(paths("others")).toEqual(["a", "c", "d"]);
  expect(paths("all")).toEqual(["a", "b", "c", "d"]);
  expect(paths("left", "a")).toEqual([]);
  expect(paths("right", "d")).toEqual([]);
  expect(paths("all", "missing")).toEqual([]);
});

it("protects drafts and does not prompt for saved tabs", () => {
  const confirm = vi.fn(() => false);
  expect(paths("saved")).toEqual(["a", "b", "d"]);
  expect(confirmTabClose(tabsToClose(docs, "b", "saved"), confirm)).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  expect(confirmTabClose(tabsToClose(docs, "b", "all"), confirm)).toBe(false);
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("\n\nc"));
});

it("keeps the active tab if possible, then prefers the anchor or an adjacent tab", () => {
  expect(tabAfterClose(docs, "a", "b", new Set(["b"]))).toBe("a");
  expect(tabAfterClose(docs, "d", "b", new Set(["c", "d"]))).toBe("b");
  expect(tabAfterClose(docs, "b", "b", new Set(["b"]))).toBe("c");
  expect(tabAfterClose(docs, "d", "d", new Set(["d"]))).toBe("c");
  expect(tabAfterClose(docs, "b", "b", new Set(["a", "b", "c", "d"]))).toBe("");
});
