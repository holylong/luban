import { describe, expect, it } from "vitest";
import { movedPath, reportPathChange, watchPathChanges } from "./desktop-path-events";

describe("the editor follows a renamed file", () => {
  it("moves the open buffer with the file and with the folder above it", () => {
    expect(movedPath("src/app.ts", { kind: "rename", from: "src/app.ts", to: "src/main.ts" })).toBe("src/main.ts");
    expect(movedPath("src/app.ts", { kind: "rename", from: "src", to: "lib" })).toBe("lib/app.ts");
    expect(movedPath("README.md", { kind: "rename", from: "src", to: "lib" })).toBe("README.md");
  });

  it("reports a trashed file as gone, including everything inside a trashed folder", () => {
    expect(movedPath("a.txt", { kind: "remove", path: "a.txt" })).toBeUndefined();
    expect(movedPath("src/app.ts", { kind: "remove", path: "src" })).toBeUndefined();
    expect(movedPath("keep.ts", { kind: "remove", path: "src" })).toBe("keep.ts");
  });

  it("does not confuse a sibling that starts with the same prefix", () => {
    expect(movedPath("src-extra/app.ts", { kind: "rename", from: "src", to: "lib" })).toBe("src-extra/app.ts");
    expect(movedPath("src-extra/app.ts", { kind: "remove", path: "src" })).toBe("src-extra/app.ts");
  });
});

describe("path announcements", () => {
  it("keeps delivering to the other listeners when one detaches mid-callback", () => {
    const seen: string[] = [];
    const stopA = watchPathChanges(change => seen.push(`a:${change.kind}`));
    const stopB = watchPathChanges(change => seen.push(`b:${change.kind}`));
    reportPathChange({ kind: "remove", path: "one" });
    stopA();
    stopB();
    let stopC = (): void => {};
    stopC = watchPathChanges(change => { seen.push(`c:${change.kind}`); stopC(); });
    const stopD = watchPathChanges(change => seen.push(`d:${change.kind}`));
    reportPathChange({ kind: "rename", from: "x", to: "y" });
    stopD();
    expect(seen).toEqual(["a:remove", "b:remove", "c:rename", "d:rename"]);
  });
});
