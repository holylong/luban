import { describe, expect, it } from "vitest";
import { newestListing, reloadPaths, sameTree } from "./desktop-tree";
import type { FileEntry } from "./types";

const file = (path: string, size = 10): FileEntry => ({ name: path.split("/").pop()!, path, type: "file", size });

describe("desktop file tree refresh", () => {
  it("reloads the root and every expanded folder, so new files appear", () => {
    const expanded = { src: true, "src/web": true, docs: false };
    expect(reloadPaths(expanded)).toEqual(["", "src", "src/web"]);
    expect(reloadPaths({})).toEqual([""]);
  });

  it("detects the changes a poll has to render", () => {
    const before = [file("a.txt"), { name: "src", path: "src", type: "dir" as const, children: [] }];
    expect(sameTree(before, [...before])).toBe(true);
    expect(sameTree(before, [file("a.txt", 11), before[1]!])).toBe(false);
    expect(sameTree(before, [file("a.txt"), file("b.txt"), before[1]!])).toBe(false);
    expect(sameTree(undefined, [])).toBe(false);
  });
});

describe("late poll answers", () => {
  it("lets a newer load answer for a folder after an older one", () => {
    expect(newestListing({}, "", 1)).toBe(true);
    expect(newestListing({ "": 1 }, "", 2)).toBe(true);
    // The same load may answer for several folders.
    expect(newestListing({ "": 1 }, "src", 1)).toBe(true);
  });

  it("drops an answer from a load that a newer one already superseded", () => {
    // Load 3 painted the folder; load 2's slow answer must not undo it.
    expect(newestListing({ "": 3 }, "", 2)).toBe(false);
    expect(newestListing({ "": 3 }, "src", 2)).toBe(true);
  });
});
