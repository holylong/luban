import { describe, expect, it } from "vitest";
import { cdCommand, copyName, pastePlan, type FileClipboard } from "./desktop-file-actions";

describe("duplicate names", () => {
  it("numbers copies the way a file manager does", () => {
    expect(copyName("a.ts")).toBe("a copy.ts");
    expect(copyName("a.ts", ["a copy.ts"])).toBe("a copy 2.ts");
    expect(copyName("a.ts", ["a copy.ts", "a copy 2.ts"])).toBe("a copy 3.ts");
  });

  it("keeps the whole name for folders and dotfiles", () => {
    expect(copyName("src")).toBe("src copy");
    expect(copyName("src", ["src copy"])).toBe("src copy 2");
    expect(copyName(".env")).toBe(".env copy");
    expect(copyName("archive.tar.gz", ["archive.tar.gz copy"])).toBe("archive.tar copy.gz");
  });
});

describe("paste planning", () => {
  const copy: FileClipboard = { paths: ["src/app.ts"], mode: "copy" };
  const cut: FileClipboard = { paths: ["src/app.ts"], mode: "cut" };

  it("copies under a free name so nothing is overwritten", () => {
    expect(pastePlan(copy, "docs")).toEqual({ steps: [{ from: "src/app.ts", to: "docs/app copy.ts", move: false }], blocked: [] });
    expect(pastePlan(copy, "docs", ["app copy.ts"])).toEqual({ steps: [{ from: "src/app.ts", to: "docs/app copy 2.ts", move: false }], blocked: [] });
  });

  it("moves a cut entry into the target folder", () => {
    expect(pastePlan(cut, "docs")).toEqual({ steps: [{ from: "src/app.ts", to: "docs/app.ts", move: true }], blocked: [] });
    expect(pastePlan(cut, "")).toEqual({ steps: [{ from: "src/app.ts", to: "app.ts", move: true }], blocked: [] });
  });

  it("skips a cut pasted back where it came from", () => {
    expect(pastePlan(cut, "src")).toEqual({ steps: [], blocked: [] });
  });

  it("reports a move that would overwrite instead of renaming it", () => {
    expect(pastePlan(cut, "docs", ["app.ts"])).toEqual({ steps: [], blocked: ["app.ts"] });
  });

  it("pastes several entries in one go", () => {
    const many: FileClipboard = { paths: ["a.ts", "b.ts"], mode: "copy" };
    expect(pastePlan(many, "src").steps.map(step => step.to)).toEqual(["src/a copy.ts", "src/b copy.ts"]);
  });
});

describe("open in terminal", () => {
  it("changes into the folder the menu was opened on", () => {
    expect(cdCommand("src/web")).toBe('cd "src/web"\n');
    expect(cdCommand("")).toBe('cd "."\n');
  });

  it("quotes so a shell cannot read the path as several commands", () => {
    expect(cdCommand('a b"c')).toBe('cd "a b\\"c"\n');
    expect(cdCommand("$HOME")).toBe('cd "\\$HOME"\n');
    expect(cdCommand("a`b")).toBe('cd "a\\`b"\n');
  });
});
