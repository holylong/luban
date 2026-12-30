import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandEvent } from "../web/client/desktop-bridge.js";

const { createWorkspace, MAX_FILE_BYTES } = createRequire(import.meta.url)("../../apps/desktop/workspace.cjs");
let root: string;
let service: ReturnType<typeof createWorkspace>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "luban-workspace-test-"));
  service = createWorkspace(root);
});
afterEach(async () => {
  service.dispose();
  // On Windows taskkill needs time to release the shell's working directory.
  await rm(root, { recursive: true, force: true, maxRetries: 6 });
});
describe("desktop workspace file actions", () => {
  it("creates an empty file and a folder inside the workspace", () => {
    mkdirSync(join(root, "src"));
    expect(service.createEntry({ path: "src/new.ts", kind: "file" })).toEqual({ path: "src/new.ts", kind: "file" });
    expect(readFileSync(join(root, "src/new.ts"), "utf8")).toBe("");
    expect(service.createEntry({ path: "docs", kind: "dir" })).toEqual({ path: "docs", kind: "dir" });
    expect(statSync(join(root, "docs")).isDirectory()).toBe(true);
  });
  it("refuses names that already exist, escape the workspace or are reserved", () => {
    writeFileSync(join(root, "taken.txt"), "x");
    expect(() => service.createEntry({ path: "taken.txt", kind: "file" })).toThrow(/already exists/);
    expect(() => service.createEntry({ path: "../escape.txt", kind: "file" })).toThrow(/Invalid workspace path/);
    expect(() => service.createEntry({ path: "node_modules", kind: "dir" })).toThrow(/Invalid workspace path/);
    expect(() => service.createEntry({ path: "missing/deep.txt", kind: "file" })).toThrow();
  });
  it("renames in place and keeps the contents", () => {
    writeFileSync(join(root, "old.md"), "# 标题");
    expect(service.renameEntry({ from: "old.md", to: "new.md" })).toEqual({ from: "old.md", to: "new.md" });
    expect(readFileSync(join(root, "new.md"), "utf8")).toBe("# 标题");
    expect(existsSync(join(root, "old.md"))).toBe(false);
  });
  it("refuses a rename onto an existing name or into another folder", () => {
    writeFileSync(join(root, "a.txt"), "a");
    writeFileSync(join(root, "b.txt"), "b");
    mkdirSync(join(root, "sub"));
    expect(() => service.renameEntry({ from: "a.txt", to: "b.txt" })).toThrow(/already exists/);
    expect(() => service.renameEntry({ from: "a.txt", to: "sub/a.txt" })).toThrow(/same folder/);
  });
  it("duplicates a file and a folder without touching the source", async () => {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/app.ts"), "export {};");
    await expect(service.copyEntry({ from: "src/app.ts", to: "src/app copy.ts" })).resolves.toEqual({ from: "src/app.ts", to: "src/app copy.ts" });
    expect(readFileSync(join(root, "src/app copy.ts"), "utf8")).toBe("export {};");
    expect(readFileSync(join(root, "src/app.ts"), "utf8")).toBe("export {};");
    await expect(service.copyEntry({ from: "src", to: "src copy" })).resolves.toEqual({ from: "src", to: "src copy" });
    expect(readFileSync(join(root, "src copy/app.ts"), "utf8")).toBe("export {};");
  });
  it("refuses to duplicate onto a name that already exists or out of the workspace", () => {
    writeFileSync(join(root, "a.txt"), "a");
    writeFileSync(join(root, "b.txt"), "b");
    expect(() => service.copyEntry({ from: "a.txt", to: "b.txt" })).toThrow(/already exists/);
    expect(() => service.copyEntry({ from: "a.txt", to: "../escape.txt" })).toThrow(/Invalid workspace path/);
    expect(() => service.copyEntry({ from: "missing.txt", to: "x.txt" })).toThrow();
  });
  it("replaces the file atomically and leaves no temp file behind", () => {
    writeFileSync(join(root, "hello.txt"), "old");
    const before = statSync(join(root, "hello.txt")).mode & 0o777;
    const original = service.readFile("hello.txt");
    const saved = service.saveFile({ ...original, content: "new" });
    expect(service.readFile("hello.txt").content).toBe("new");
    expect(saved.revision).toBe(service.readFile("hello.txt").revision);
    // A leftover temp file would appear in the tree as `.hello.txt.<uuid>.tmp`.
    expect(readdirSync(root).filter(name => name.endsWith(".tmp"))).toEqual([]);
    expect(statSync(join(root, "hello.txt")).mode & 0o777).toBe(before);
  });
  it("moves a cut entry into a folder and reports the new path", () => {
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "a.txt"), "a");
    expect(service.moveEntry({ from: "a.txt", into: "docs" })).toEqual({ from: "a.txt", to: "docs/a.txt" });
    expect(existsSync(join(root, "a.txt"))).toBe(false);
    expect(readFileSync(join(root, "docs/a.txt"), "utf8")).toBe("a");
  });
  it("refuses a move onto an existing entry or into itself", () => {
    mkdirSync(join(root, "docs"));
    mkdirSync(join(root, "docs/inner"));
    writeFileSync(join(root, "docs/a.txt"), "a");
    writeFileSync(join(root, "b.txt"), "b");
    writeFileSync(join(root, "docs/b.txt"), "b");
    expect(() => service.moveEntry({ from: "b.txt", into: "docs" })).toThrow(/already exists/);
    expect(() => service.moveEntry({ from: "docs", into: "docs/inner" })).toThrow(/into itself/);
    expect(() => service.moveEntry({ from: "b.txt", into: "docs/a.txt" })).toThrow(/not a directory/);
  });
});

const waitFor = async (predicate: () => boolean, timeout = 5000) => {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for command");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};
const nodeCommand = (script: string) => `"${process.execPath}" -e ${process.platform === "win32" ? `"${script.replaceAll('"', '\\"')}"` : `'${script.replaceAll("'", "'\\''")}'`}`;

describe("desktop workspace security", () => {
  it("reads and saves text with hash revisions and rejects stale saves", () => {
    writeFileSync(join(root, "hello.txt"), "hello 🌍\n");
    const original = service.readFile("hello.txt");
    expect(original).toMatchObject({ path: "hello.txt", content: "hello 🌍\n" });
    expect(original.revision).toMatch(/^[a-f0-9]{64}$/);
    const saved = service.saveFile({ ...original, content: "new" });
    expect(saved.revision).not.toBe(original.revision);
    expect(readFileSync(join(root, "hello.txt"), "utf8")).toBe("new");
    expect(() => service.saveFile({ ...original, content: "stale" })).toThrow(/conflict/i);
    writeFileSync(join(root, "hello.txt"), "external edit");
    expect(() => service.saveFile({ ...saved, content: "overwrite" })).toThrow(/conflict/i);
    expect(service.readFile("hello.txt").content).toBe("external edit");
  });
  it("rejects absolute paths, traversal, excluded paths, and symlink escapes", () => {
    writeFileSync(join(root, "text"), "safe");
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "config"), "secret");
    symlinkSync(tmpdir(), join(root, "outside"), "dir");
    symlinkSync(join(root, "text"), join(root, "link"));
    for (const value of [join(root, "text"), "../text", "a/../text", "a\\text", "C:/text", ".git/config", "outside/anything", "link"]) {
      expect(() => service.readFile(value)).toThrow();
      expect(() => service.saveFile({ path: value, content: "unsafe", revision: "x" })).toThrow();
    }
    expect(readFileSync(join(root, "text"), "utf8")).toBe("safe");
  });
  it("rejects binary, invalid UTF-8, oversized files and invalid save content", () => {
    for (const [name, buffer] of [["binary", Buffer.from([0, 1])], ["invalid", Buffer.from([0xff])], ["large", Buffer.alloc(MAX_FILE_BYTES + 1, 65)]] as const) {
      writeFileSync(join(root, name), buffer);
      expect(() => service.readFile(name)).toThrow();
    }
    writeFileSync(join(root, "text"), "safe");
    const original = service.readFile("text");
    for (const content of ["\0", "\ud800", "x".repeat(MAX_FILE_BYTES + 1)]) {
      expect(() => service.saveFile({ ...original, content })).toThrow();
    }
    expect(service.readFile("text").content).toBe("safe");
  });
  it("reports the size limit in MB and names UTF-16 instead of binary", () => {
    writeFileSync(join(root, "huge.txt"), Buffer.alloc(MAX_FILE_BYTES + 1, 65));
    expect(() => service.readFile("huge.txt")).toThrow("File exceeds 4 MB limit");
    writeFileSync(join(root, "utf16.txt"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hi", "utf16le")]));
    expect(() => service.readFile("utf16.txt")).toThrow(/UTF-16/);
  });
  it("exposes only media files, streamed without the text limit", () => {
    writeFileSync(join(root, "clip.mp4"), Buffer.from([0, 0, 0, 24]));
    writeFileSync(join(root, "notes.txt"), "text");
    writeFileSync(join(root, "larger.mp3"), Buffer.alloc(MAX_FILE_BYTES + 1, 1));
    expect(service.mediaFile("clip.mp4")).toMatchObject({ path: "clip.mp4", size: 4, type: "video/mp4" });
    expect(service.mediaFile("larger.mp3").type).toBe("audio/mpeg");
    expect(() => service.mediaFile("notes.txt")).toThrow(/media/i);
    expect(() => service.mediaFile("../clip.mp4")).toThrow();
    expect(() => service.mediaFile(".git/clip.mp4")).toThrow();
  });
  it("lists bounded relative files without excluded directories or symlinks", () => {
    for (const directory of ["src", ".git", "node_modules", "dist"]) {
      mkdirSync(join(root, directory));
      writeFileSync(join(root, directory, "file"), "text");
    }
    symlinkSync(join(root, "src"), join(root, "linked"), "dir");
    expect(service.listFiles()).toEqual(["src/file"]);
  });
  it("revokes all operations when disposed", () => {
    service.dispose();
    expect(() => service.listFiles()).toThrow(/closed/);
    expect(() => service.runCommand("echo no")).toThrow(/closed/);
  });
});

describe("desktop command lifecycle", () => {
  it("decodes stdout and stderr separately across command output chunks", async () => {
    const events: CommandEvent[] = [];
    service.dispose();
    service = createWorkspace(root, (event: CommandEvent) => events.push(event));
    const { id } = service.runCommand(nodeCommand(
      "process.stdout.write(Buffer.from([0xe4,0xb8]));" +
      "setTimeout(() => {process.stderr.write(String.fromCodePoint(0x9519));process.stdout.write(Buffer.from([0xad]))}, 200)",
    ));
    await waitFor(() => events.some(event => event.id === id && event.kind === "exit"));
    const text = events.filter(event => event.kind === "output").map(event => event.text).join("");
    expect([...text].sort()).toEqual(["中", "错"]);
  });
  it("runs in the workspace, streams output and emits exit", async () => {
    const events: CommandEvent[] = [];
    service.dispose();
    service = createWorkspace(root, (event: CommandEvent) => events.push(event));
    const { id } = service.runCommand(nodeCommand("console.log(process.cwd())"));
    await waitFor(() => events.some(event => event.id === id && event.kind === "exit"));
    expect(events.filter(event => event.kind === "output").map(event => event.text).join("")).toContain(root);
  });
  it("limits concurrency and stops the process group", async () => {
    const events: CommandEvent[] = [];
    service.dispose();
    service = createWorkspace(root, (event: CommandEvent) => events.push(event), { maxCommands: 1 });
    const { id } = service.runCommand(nodeCommand("console.log('ready'); setInterval(() => {}, 1000)"));
    expect(() => service.runCommand("echo too-many")).toThrow(/concurrent/);
    await waitFor(() => events.some(event => event.kind === "output"));
    service.stopCommand(id);
    await waitFor(() => events.some(event => event.id === id && event.kind === "exit"));
  });
  it("bounds output and terminates overflowing commands", async () => {
    const events: CommandEvent[] = [];
    service.dispose();
    service = createWorkspace(root, (event: CommandEvent) => events.push(event), { maxOutputBytes: 100 });
    service.runCommand(nodeCommand("setInterval(() => console.log('x'.repeat(1000)), 5)"));
    await waitFor(() => events.some(event => event.kind === "exit"));
    expect(events.filter(event => event.kind === "output").reduce((sum, event) => sum + Buffer.byteLength(event.text), 0)).toBeLessThanOrEqual(100);
  });
  it("kills commands on dispose and suppresses events to a new workspace", async () => {
    const events: CommandEvent[] = [];
    service.dispose();
    service = createWorkspace(root, (event: CommandEvent) => events.push(event));
    service.runCommand(nodeCommand("console.log('ready'); setTimeout(() => console.log('late'), 400)"));
    await waitFor(() => events.length > 0);
    service.dispose();
    const count = events.length;
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(events).toHaveLength(count);
  });
});

describe("desktop workspace terminal", () => {
  it.skipIf(process.platform !== "win32")("round-trips Chinese cmd input, paths, UTF-8 tools and xterm Enter on CP936", async () => {
    const chcp = join(process.env.SystemRoot!, "System32", "chcp.com");
    if (!/\b936\b/u.test(execFileSync(chcp, [], { windowsHide: true, encoding: "latin1" }))) return;
    const dir = "中文 目录";
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, "目录.txt"), "");
    writeFileSync(join(root, dir, "测试文件.txt"), "");
    let output = "";
    let exited = false;
    service.dispose();
    service = createWorkspace(root, (event: CommandEvent) => {
      if (event.kind === "exit") exited = true;
      else output += event.text;
    });
    const { id } = service.startTerminal({ flowControl: true });
    service.resumeTerminalOutput(id);
    await waitFor(() => output.includes(">") || exited);
    expect(output).not.toContain("\ufffd");
    const type = (data: string) => service.writeTerminal({ id, data });
    type('cd "中文 ');
    type('目录"');
    type("\r");
    type("dir /b\n");
    type(nodeCommand("console.log(String.fromCodePoint(0x754c, 0x1f30d))") + "\r\n");
    type("echo 中文正常\r");
    await waitFor(() => output.includes("\r\n中文正常\r\n") || exited);
    expect(output).toContain(join(root, dir) + ">");
    expect(output).toContain("\r\n目录.txt\r\n");
    expect(output).toContain("\r\n测试文件.txt\r\n");
    expect(output).toContain("界🌍");
    expect(output).not.toContain("\ufffd");
    expect(exited).toBe(false);
    type("exit\r");
    await waitFor(() => exited);
  }, 15000);

  it("drains more than 32 MiB in bounded batches and keeps the same shell interactive", async () => {
    service.dispose();
    let chars = 0;
    let messages = "";
    let batches = 0;
    let exited = false;
    service = createWorkspace(root, (event: CommandEvent) => {
      if (event.kind === "exit") { exited = true; return; }
      // Count the payload without retaining it or relying on the prompt length.
      const rest = event.text.replace(/界+/gu, "");
      chars += event.text.length - rest.length;
      messages += rest;
      // Hold the first batch to simulate a busy renderer.
      if (event.paused) {
        batches += 1;
        if (batches > 1) setImmediate(() => service.resumeTerminalOutput(event.id));
      }
    });
    const { id } = service.startTerminal({ flowControl: true });
    const count = 11 * 1024 * 1024; // 33 MiB of three-byte UTF-8 characters.
    const command = nodeCommand(`process.stdout.write(String.fromCodePoint(0x754c).repeat(${count})); console.log('END_' + 42)`);
    service.writeTerminal({ id, data: command + "\n" });
    service.resumeTerminalOutput(id);
    await waitFor(() => batches > 0 || exited);
    const held = chars;
    expect(held * 3).toBeLessThan(256 * 1024);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(chars).toBe(held);
    expect(exited).toBe(false);
    service.resumeTerminalOutput(id);
    await waitFor(() => messages.includes("END_42") || exited, 15000);
    expect(chars).toBe(count);
    expect(batches).toBeGreaterThan(1);
    expect(exited).toBe(false);
    service.writeTerminal({ id, data: nodeCommand("console.log('NEXT_' + 43)") + "\n" });
    await waitFor(() => messages.includes("NEXT_43"));
    service.stopTerminal(id);
    await waitFor(() => exited);
  }, 25000);

  it("can close a paused terminal without waiting for the renderer", async () => {
    const events: CommandEvent[] = [];
    service.dispose();
    service = createWorkspace(root, (event: CommandEvent) => events.push(event));
    const { id } = service.startTerminal({ flowControl: true });
    service.resumeTerminalOutput(id);
    service.writeTerminal({ id, data: nodeCommand("process.stdout.write('x'.repeat(1024 * 1024))") + "\n" });
    await waitFor(() => events.some(event => event.paused));
    service.stopTerminal(id);
    await waitFor(() => events.some(event => event.kind === "exit"));
    expect(events.every(event => event.terminal && event.id === id)).toBe(true);
    expect(() => service.resumeTerminalOutput(id)).not.toThrow();
    expect(() => service.writeTerminal({ id, data: "x" })).toThrow(/not running/u);
  });

  it("streams independent pty shells up to the workspace terminal limit", async () => {
    const events: CommandEvent[] = [];
    service.dispose();
    const terminalService = createWorkspace(root, (event: CommandEvent) => events.push(event), { maxTerminals: 2 });
    try {
      const started = terminalService.startTerminal({ cols: 88, rows: 24 });
      expect(started.id).toMatch(/^[0-9a-f-]{36}$/u);
      expect(started.cols).toBe(88);
      expect(started.rows).toBe(24);
      const second = terminalService.startTerminal({ cols: 80, rows: 20 });
      expect(second.id).not.toBe(started.id);
      expect(() => terminalService.startTerminal({ cols: 80, rows: 20 })).toThrow(/最多可同时运行 2 个终端/u);
      terminalService.stopTerminal(second.id);
      if (!started.pty) return; // No python3 or script on this host: the shell degrades.
      await waitFor(() => events.some(event => event.id === started.id && event.kind === "output"), 15000);
      const check = nodeCommand("console.log([process.stdout.isTTY,process.env.TERM,process.env.COLORTERM,process.env.TERM_PROGRAM].join(':'))");
      terminalService.writeTerminal({ id: started.id, data: check + "\n" });
      await waitFor(() => events.map(event => event.text).join("").includes("true:xterm-256color:truecolor:luban"), 15000);
      // The panel can grow after the shell starts; the pty must follow it.
      const resized = terminalService.resizeTerminal({ id: started.id, cols: 100, rows: 40 });
      expect(resized.resized).toBe(true);
      terminalService.writeTerminal({ id: started.id, data: "stty size\n" });
      await waitFor(() => /40 100/u.test(events.map(event => event.text).join("")), 15000);
      expect(() => terminalService.resizeTerminal({ id: started.id, cols: 0, rows: 0 })).not.toThrow();
      expect(() => terminalService.resizeTerminal({ id: "missing", cols: 80, rows: 20 })).toThrow(/not running/u);
      terminalService.stopTerminal(started.id);
      await waitFor(() => events.some(event => event.id === started.id && event.kind === "exit"), 15000);
      expect(() => terminalService.writeTerminal({ id: started.id, data: "x" })).toThrow(/not running/u);
    } finally { terminalService.dispose(); }
  });
  it("rejects malformed terminal input", () => {
    service.dispose();
    service = createWorkspace(root);
    const started = service.startTerminal({ cols: 90, rows: 20 });
    expect(() => service.writeTerminal({ id: started.id, data: 42 as unknown as string })).toThrow(/Invalid terminal input/u);
    expect(() => service.writeTerminal({ id: "missing", data: "x" })).toThrow(/not running/u);
    service.stopTerminal(started.id);
  });
});

describe("desktop office previews", () => {
  const { zipOf, wordDocOf } = createRequire(import.meta.url)("../../scripts/test-fixtures.cjs");
  it("routes spreadsheet and document files to their parsers", () => {
    writeFileSync(join(root, "预算.xlsx"), zipOf({
      "xl/workbook.xml": `<workbook xmlns:r="r"><sheets><sheet name="预算" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>房租</t></is></c></row></sheetData></worksheet>`,
    }));
    writeFileSync(join(root, "说明.doc"), wordDocOf("第一段\r第二段"));
    const sheet = service.readPreview("预算.xlsx");
    expect(sheet).toMatchObject({ kind: "sheet", path: "预算.xlsx" });
    expect(sheet.sheets[0].rows[0].cells[0]).toEqual({ text: "房租" });
    const word = service.readPreview("说明.doc");
    expect(word.kind).toBe("word");
    expect(word.blocks).toEqual([{ type: "paragraph", text: "第一段" }, { type: "paragraph", text: "第二段" }]);
  });

  it("reports why a document cannot be previewed", () => {
    writeFileSync(join(root, "broken.xls"), "not a workbook");
    expect(() => service.readPreview("broken.xls")).toThrow(/复合文档/);
  });
});

// git is not a dependency of the app, so a machine without it must not fail the
// suite: the panel calls it just like the test does.
const gitReady = (() => { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", "-C", dir, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  });
}

describe("desktop git panel", () => {
  const setUser = (dir: string): void => {
    git(dir, "config", "user.email", "tester@example.com");
    git(dir, "config", "user.name", "tester");
    git(dir, "config", "commit.gpgsign", "false");
  };

  it.skipIf(!gitReady)("commits what the panel staged and pushes it to a remote", async () => {
    git(root, "init", "-q");
    setUser(root);
    writeFileSync(join(root, "a.txt"), "first\n");
    await service.gitStage({ path: "a.txt", staged: true });
    expect(await service.gitInfo()).toMatchObject({ branch: "main", upstream: "", ahead: 0, detached: false });
    const committed = await service.gitCommit({ message: "第一个提交" });
    expect(committed.output).toContain("第一个提交");
    expect(git(root, "log", "--oneline")).toContain("第一个提交");

    const remote = mkdtempSync(join(tmpdir(), "luban-git-remote-"));
    try {
      git(remote, "init", "-q", "--bare");
      git(root, "remote", "add", "origin", remote);
      const pushed = await service.gitPush();
      expect(pushed.info.upstream).toBe("origin/main");
      expect(git(remote, "log", "--oneline")).toContain("第一个提交");
      // A second push has nothing to send; it must not fail or hang.
      await expect(service.gitPush()).resolves.toMatchObject({ info: { ahead: 0 } });
    } finally { rmSync(remote, { recursive: true, force: true }); }
  });

  it.skipIf(!gitReady)("refuses an empty message, an empty index and another folder's staged work", async () => {
    git(root, "init", "-q");
    setUser(root);
    writeFileSync(join(root, "a.txt"), "x");
    await expect(service.gitCommit({ message: "   " })).rejects.toThrow(/提交信息/u);
    await expect(service.gitCommit({ message: "empty" })).rejects.toThrow(/已暂存的改动/u);

    // The library is opened on a subfolder of a bigger repository: committing the
    // whole index would ship a file this window never showed.
    const repo = mkdtempSync(join(tmpdir(), "luban-git-nested-"));
    mkdirSync(join(repo, "app"));
    writeFileSync(join(repo, "app", "main.ts"), "x\n");
    writeFileSync(join(repo, "outside.txt"), "y\n");
    const nested = createWorkspace(join(repo, "app"));
    try {
      git(repo, "init", "-q");
      setUser(repo);
      git(repo, "add", "--", "outside.txt");
      await expect(nested.gitCommit({ message: "nested" })).rejects.toThrow(/本工作区之外/u);
    } finally {
      nested.dispose();
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("desktop search without ripgrep", () => {
  it("falls back to reading the tree in Node when the binary is missing", async () => {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "const hello = 1;\n// hello again\n");
    writeFileSync(join(root, "README.md"), "hello from docs\n");
    const offline = createWorkspace(root, () => {}, { searchBinary: "luban-missing-ripgrep-binary" });
    try {
      const { results, truncated } = await offline.searchFiles({ query: "hello", glob: "", regex: false, caseSensitive: false });
      expect(truncated).toBe(false);
      expect(results).toEqual([
        { path: "README.md", line: 1, text: "hello from docs" },
        { path: "src/a.ts", line: 1, text: "const hello = 1;" },
        { path: "src/a.ts", line: 2, text: "// hello again" },
      ]);
      const filtered = await offline.searchFiles({ query: "hello", glob: "*.ts", regex: false, caseSensitive: false });
      expect(filtered.results.map(hit => hit.path)).toEqual(["src/a.ts", "src/a.ts"]);
      const cased = await offline.searchFiles({ query: "Hello", glob: "", regex: false, caseSensitive: true });
      expect(cased.results).toEqual([]);
      await expect(offline.searchFiles({ query: "(", glob: "", regex: true, caseSensitive: false })).rejects.toThrow(/正则表达式无效/u);
    } finally { offline.dispose(); }
  });
});
