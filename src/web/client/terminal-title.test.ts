import { describe, expect, it } from "vitest";
import { terminalCwd, terminalLabel, terminalTitle } from "./terminal-title";

describe("desktop terminal tab titles", () => {
  it("starts with the workspace or the directory selected in the file tree", () => {
    expect(terminalLabel({}, "/work/luban/")).toEqual({ name: "luban", title: "/work/luban/" });
    expect(terminalLabel({ cwd: "src/web" }, "/work/luban")).toEqual({ name: "web", title: "/work/luban/src/web" });
    expect(terminalLabel({ cwd: "src/前 端" }, "C:\\work\\demo\\")).toEqual({ name: "前 端", title: "C:\\work\\demo\\src\\前 端" });
    expect(terminalLabel({ cwd: "/" }, "/work/luban").name).toBe("/");
  });

  it("follows shell titles without showing the login or replacing a folder with a generic shell name", () => {
    expect(terminalLabel(terminalTitle("me@host: ~/work/项目 A"), "/work")).toEqual({ name: "项目 A", title: "~/work/项目 A" });
    expect(terminalTitle("user@host:/opt/app")).toEqual({ cwd: "/opt/app" });
    expect(terminalTitle("D:\\Data\\test")).toEqual({ cwd: "D:\\Data\\test" });
    for (const title of ["bash", "zsh", "cmd.exe", "", "bad\u202etitle", "name\nbroken"]) expect(terminalTitle(title)).toEqual({});
  });

  it("shows a reported program without command arguments and keeps the directory in its tooltip", () => {
    const info = { cwd: "/work/app", ...terminalTitle("npm run dev --port 3000") };
    expect(terminalLabel(info, "/work")).toEqual({ name: "npm", title: "npm — /work/app" });
  });

  it("decodes only valid file URLs from OSC 7", () => {
    expect(terminalCwd("file://host/tmp/%E5%9B%BE%20A")).toBe("/tmp/图 A");
    expect(terminalCwd("file:///D:/Code/test")).toBe("D:/Code/test");
    for (const uri of ["https://host/path", "file:///bad%xx", "file:///tmp/%00", ""]) expect(terminalCwd(uri)).toBeUndefined();
  });
});
