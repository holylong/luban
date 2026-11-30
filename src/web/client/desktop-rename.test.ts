import { describe, expect, it } from "vitest";
import { closesAfterBlur, closesWithoutWriting, entryName, type FileEdit } from "./desktop-rename";

const rename = (path: string, value: string): FileEdit => ({ mode: "rename", dir: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "", path, value });

describe("inline rename row", () => {
  it("takes the current name of the entry being renamed", () => {
    expect(entryName("app.ts")).toBe("app.ts");
    expect(entryName("src/web/app.ts")).toBe("app.ts");
    expect(entryName("src/deep")).toBe("deep");
  });

  it("treats an unchanged name as a cancel, so Enter can always close the row", () => {
    // The workspace service rejects from === to with "already exists"; before
    // this the row stayed open after that error and Enter, Escape and clicking
    // away all left the inline input on screen.
    expect(closesWithoutWriting(rename("src/app.ts", "app.ts"), "app.ts")).toBe(true);
    expect(closesWithoutWriting(rename("src/app.ts", "  app.ts  "), "  app.ts  ")).toBe(true);
    expect(closesWithoutWriting(rename("README.md", "README.md"), "README.md")).toBe(true);
  });

  it("still writes when the name really changed", () => {
    expect(closesWithoutWriting(rename("src/app.ts", "main.ts"), "main.ts")).toBe(false);
    // A different case is a different name on a case-sensitive disk.
    expect(closesWithoutWriting(rename("src/App.ts", "app.ts"), "app.ts")).toBe(false);
  });

  it("never short-circuits the create rows", () => {
    expect(closesWithoutWriting({ mode: "new-file", dir: "", value: "a.ts" }, "a.ts")).toBe(false);
    expect(closesWithoutWriting({ mode: "new-folder", dir: "src", value: "lib" }, "lib")).toBe(false);
    expect(closesWithoutWriting(undefined, "a.ts")).toBe(false);
  });

  it("does not close a rename row for a blank name", () => {
    // Blank is a validation error ("名字不能为空"), not a silent cancel.
    expect(closesWithoutWriting(rename("src/app.ts", ""), "")).toBe(false);
  });
});

describe("closing the naming row on blur", () => {
  it("closes when focus moves to a real element outside the row", () => {
    expect(closesAfterBlur({ id: "elsewhere" }, { contains: () => false })).toBe(true);
  });

  it("keeps the typed name when the click lands on empty space or the window loses focus", () => {
    // relatedTarget is null for a click on empty space and for an alt-tab;
    // closing there threw the half-typed name away without a trace.
    expect(closesAfterBlur(null, { contains: () => false })).toBe(false);
    expect(closesAfterBlur(undefined, undefined)).toBe(false);
  });

  it("keeps the row while focus stays inside it", () => {
    const node = { id: "input" };
    expect(closesAfterBlur(node, { contains: (other: unknown) => other === node })).toBe(false);
  });
});
