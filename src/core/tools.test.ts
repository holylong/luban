import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createTools, loginEnvironment, shellCommandArgs, warmLoginEnvironment } from "./tools.js";
import { defaultSandboxSettings } from "./sandbox.js";
import type { LubanConfig } from "./types.js";

async function setup(overrides: Partial<LubanConfig> = {}) {
  const workspace = await mkdtemp(join(tmpdir(), "luban-tools-"));
  await mkdir(join(workspace, "src"));
  await writeFile(join(workspace, "src", "a.ts"), "export const answer = 41;\n");
  const model = { id: "test/model", provider: "test", model: "model", name: "model", baseUrl: "", apiKey: "" };
  const config: LubanConfig = {
    home: workspace, workspace, project: "test", model, models: [model], maxTokens: 1000,
    temperature: 0, timeoutMs: 1000, maxSteps: 10, backendUrl: "", permissionMode: "allow",
    ...overrides,
  };
  return { workspace, config, tools: createTools(config), signal: new AbortController().signal };
}

describe("workspace tools", () => {
  it("binds restart permission to the exact command, including background execution", async () => {
    const { tools, signal } = await setup();
    const bash = tools.get("bash")!;
    // Harmless output with a compound form deliberately triggers the warning.
    const command = "printf reboot; printf approved";
    try {
      expect(bash.commandReview?.({ command })?.reason).toContain("重启");
      await expect(bash.execute({ command, confirmedRestartCommand: command }, signal)).rejects.toThrow();
      await expect(bash.execute({ command }, signal, { confirmedRestartCommand: "reboot" })).rejects.toThrow(/blocked/);
      expect(await bash.execute({ command }, signal, { confirmedRestartCommand: command })).toBe("rebootapproved");
      await expect(bash.execute({ command }, signal)).rejects.toThrow(/blocked/);
      await expect(bash.execute({ command, background: true }, signal)).rejects.toThrow(/blocked/);
      expect(await bash.execute({ command, background: true }, signal, { confirmedRestartCommand: command })).toMatch(/background task/);
    } finally { bash.close?.(); }
  });

  it("checks the exact one-call outside grant before foreground, PTY and background launches", async () => {
    const { tools, signal, workspace } = await setup({ sandbox: { ...defaultSandboxSettings(), askOutsideShell: true } });
    const bash = tools.get("bash")!;
    const command = "cd .. && echo checked";
    try {
      expect(bash.commandReview?.({ command })).toMatchObject({ kind: "outside" });
      for (const mode of [{}, { background: true }, { pty: true }]) {
        await expect(bash.execute({ command, ...mode, confirmedOutsideCommand: command }, signal)).rejects.toThrow(/invalid arguments for bash/);
        await expect(bash.execute({ command, ...mode }, signal)).rejects.toThrow(/blocked/);
        await expect(bash.execute({ command, ...mode }, signal, { confirmedOutsideCommand: "cd .." })).rejects.toThrow(/blocked/);
        await expect(bash.execute({ command, ...mode }, signal, { confirmedRestartCommand: command, confirmedOutsidePath: workspace })).rejects.toThrow(/blocked/);
      }
      expect(await bash.execute({ command }, signal, { confirmedOutsideCommand: command })).toContain("checked");
      await expect(bash.execute({ command }, signal)).rejects.toThrow(/blocked/);
      expect(await bash.execute({ command, background: true }, signal, { confirmedOutsideCommand: command })).toContain("background task");
      const denied = "cat ../.env";
      await expect(bash.execute({ command: denied }, signal, { confirmedOutsideCommand: denied })).rejects.toThrow(/sensitive/);
    } finally { bash.close?.(); }
  });

  it("reads, searches, edits and runs commands", async () => {
    const { workspace, tools, signal } = await setup();
    expect(await tools.get("read_file")!.execute({ path: "src/a.ts" }, signal)).toContain("answer = 41");
    expect(await tools.get("grep_files")!.execute({ pattern: "answer" }, signal)).toContain("src/a.ts:1");
    await tools.get("edit_file")!.execute({ path: "src/a.ts", old_text: "41", new_text: "42" }, signal);
    expect(await readFile(join(workspace, "src", "a.ts"), "utf8")).toContain("42");
    expect(await tools.get("bash")!.execute({ command: "printf node-ok" }, signal)).toBe("node-ok");
  });

  it("rejects paths outside the workspace", async () => {
    const { tools, signal } = await setup();
    await expect(tools.get("read_file")!.execute({ path: "../secret" }, signal)).rejects.toThrow("escapes workspace");
  });

  it("requires both opt-in and a matching one-call grant for outside file tools", async () => {
    const base = await setup();
    const outside = await mkdtemp(join(tmpdir(), "luban-outside-"));
    const outsideFile = join(outside, "b.ts");
    await writeFile(outsideFile, "export const b = 1;\n");
    const signal = base.signal;

    const jailed = base.tools;
    await expect(jailed.get("read_file")!.execute({ path: join(outside, "b.ts") }, signal)).rejects.toThrow("escapes workspace");
    await expect(jailed.get("list_dir")!.execute({ path: ".." }, signal)).rejects.toThrow("escapes workspace");
    await expect(jailed.get("write_file")!.execute({ path: join(outside, "c.ts"), content: "x" }, signal)).rejects.toThrow("escapes workspace");

    const open = await setup({ workspace: base.workspace, home: base.workspace, sandbox: { ...defaultSandboxSettings(), allowOutsideWorkspace: true } });
    const readGrant = { confirmedOutsidePath: await realpath(outsideFile) };
    const dirGrant = { confirmedOutsidePath: await realpath(outside) };
    const writeGrant = { confirmedOutsidePath: join(dirGrant.confirmedOutsidePath, "c.ts") };
    await expect(open.tools.get("read_file")!.execute({ path: outsideFile }, signal)).rejects.toThrow("confirmation");
    await expect(open.tools.get("read_file")!.execute({ path: outsideFile }, signal, dirGrant)).rejects.toThrow("confirmation");
    expect(await open.tools.get("read_file")!.execute({ path: relative(base.workspace, outsideFile) }, signal, readGrant)).toContain("b = 1");
    expect(await open.tools.get("read_file")!.execute({ path: outsideFile }, signal, readGrant)).toContain("b = 1");
    expect(await open.tools.get("list_dir")!.execute({ path: outside }, signal, dirGrant)).toContain("b.ts");
    await open.tools.get("write_file")!.execute({ path: join(outside, "c.ts"), content: "created\n" }, signal, writeGrant);
    expect(await readFile(join(outside, "c.ts"), "utf8")).toBe("created\n");
    await open.tools.get("edit_file")!.execute({ path: join(outside, "c.ts"), old_text: "created", new_text: "edited" }, signal, writeGrant);
    expect(await readFile(join(outside, "c.ts"), "utf8")).toBe("edited\n");

    // apply_patch stays git-based, so a patch header outside the repo is still refused.
    await expect(open.tools.get("apply_patch")!.execute({ patch: "--- a/../c.ts\n+++ b/../c.ts\n@@ -1 +1 @@\n-edited\n+touched\n" }, signal)).rejects.toThrow("escapes workspace");
  });

  // The decision-engine switch: the advisor tool exists only in kev mode, so
  // the default tool list (and therefore the prompt) is unchanged.
  it("registers kev_decide only when the decision engine is kev", async () => {
    const kev = { mode: "kev" as const, url: "http://127.0.0.1:8008", apiKey: "", model: "kev-latest", timeoutSeconds: 30 };
    const off = await setup({ kev: { ...kev, mode: "model" } });
    expect(off.tools.has("kev_decide")).toBe(false);
    const on = await setup({ kev });
    expect(on.tools.has("kev_decide")).toBe(true);
    // kev mode without a server URL is inert, matching the config fallback.
    const urlLess = await setup({ kev: { ...kev, url: "" } });
    expect(urlLess.tools.has("kev_decide")).toBe(false);
  });

  // Non-zero exits are reported as data rather than failing the tool. The
  // previous contract rejected them, which turned ordinary exploration
  // (`grep` with no match, `git diff --quiet`, `test -f`, `command -v`) into
  // "TOOL ERROR" and hid the difference between "returned 1" and "could not
  // run". The model still sees the code and the output, so nothing is lost.
  it("reports a non-zero exit as data while keeping the output", async () => {
    const { tools, signal } = await setup();
    const result = await tools.get("bash")!.execute({ command: "printf failed; exit 7" }, signal);
    expect(result).toContain("failed");
    expect(result).toContain("[exit code: 7]");
  });

  it("reports the exit code of a failing pipeline", async () => {
    const { tools, signal } = await setup();
    // pipefail is enabled, so the pipeline reports the failing left-hand side.
    expect(await tools.get("bash")!.execute({ command: "false | true" }, signal)).toContain("[exit code: 1]");
  });

  it.skipIf(process.platform === "win32")("reuses the login profile instead of re-sourcing it per command", async () => {
    // One capture per process: the profile's PATH, nvm shims and shellenv are
    // carried into a non-login shell, which is what costs seconds per call.
    await warmLoginEnvironment();
    const environment = loginEnvironment();
    expect(environment?.PATH).toBeTruthy();
    expect(shellCommandArgs(false, "true", environment)).toEqual(["-c", "set -o pipefail\ntrue"]);
    expect(shellCommandArgs(false, "true")).toEqual(["-lc", "set -o pipefail\ntrue"]);
  }, 30_000);

  it.skipIf(process.platform === "win32")("uses bash semantics regardless of the user's login shell", async () => {
    const original = process.env.SHELL;
    const { tools, signal } = await setup();
    try {
      for (const shell of ["/bin/sh", "/nonexistent/fish"]) {
        process.env.SHELL = shell;
        await expect(tools.get("bash")!.execute({ command: '[[ -n "$BASH_VERSION" ]] && printf compatible' }, signal)).resolves.toBe("compatible");
        expect(await tools.get("bash")!.execute({ command: "false | true" }, signal)).toContain("[exit code: 1]");
      }
    } finally {
      if (original === undefined) delete process.env.SHELL;
      else process.env.SHELL = original;
    }
  });

  it("applies a checked unified diff and rejects escaping patch paths", async () => {
    const { workspace, tools, signal } = await setup();
    const patch = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-export const answer = 41;",
      "+export const answer = 42;",
      "",
    ].join("\n");
    await expect(tools.get("apply_patch")!.execute({ patch }, signal)).resolves.toContain("1 file");
    await expect(readFile(join(workspace, "src/a.ts"), "utf8")).resolves.toContain("42");
    await expect(tools.get("apply_patch")!.execute({ patch: "--- a/../bad\n+++ b/../bad\n@@ -0,0 +1 @@\n+x\n" }, signal))
      .rejects.toThrow("escapes workspace");
  });

  it("discovers and reads project skills", async () => {
    const { workspace, tools, signal } = await setup();
    await mkdir(join(workspace, ".luban", "skills", "review"), { recursive: true });
    await writeFile(join(workspace, ".luban", "skills", "review", "SKILL.md"), "# Review\nCheck the diff.\n");
    await expect(tools.get("list_skills")!.execute({}, signal)).resolves.toContain("review");
    await expect(tools.get("read_skill")!.execute({ name: "review" }, signal)).resolves.toContain("Check the diff");
  });

  it("accepts stdin on running background tasks", async () => {
    if (process.platform === "win32") return;
    const { tools, signal } = await setup();
    const started = await tools.get("bash")!.execute({ command: "cat", background: true }, signal);
    const id = started.split(" ")[2]!;
    await expect(tools.get("send_background_input")!.execute({ task_id: id, input: "hello-stdin" }, signal)).resolves.toContain("sent");
    // Poll instead of sleeping a fixed 120ms: a two-core CI runner can take a
    // second to schedule `cat` and flush the pipe.
    const output = async (): Promise<string> =>
      String(JSON.parse(await tools.get("get_background_task")!.execute({ task_id: id }, signal)).output ?? "");
    await expect.poll(output, { timeout: 10_000 }).toContain("hello-stdin");
    expect(await output()).toContain("hello-stdin");
    await expect(tools.get("stop_background_task")!.execute({ task_id: id }, signal)).resolves.toContain("stopping");
  });

  it("allocates a real PTY when requested", async () => {
    const { tools, signal } = await setup();
    const { ptyScriptBinary } = await import("./tools.js");
    if (process.platform === "win32" || !ptyScriptBinary()) return;
    await expect(tools.get("bash")!.execute({ command: "if [ -t 1 ]; then echo IS_TTY; else echo NO_TTY; fi", pty: true }, signal))
      .resolves.toContain("IS_TTY");
    await expect(tools.get("bash")!.execute({ command: "if [ -t 1 ]; then echo IS_TTY; else echo NO_TTY; fi" }, signal))
      .resolves.toContain("NO_TTY");
  });

  it("runs and observes background commands", async () => {
    const { tools, signal } = await setup();
    const started = await tools.get("bash")!.execute({ command: "printf bg-ok", background: true }, signal);
    const id = started.split(" ")[2]!;
    // Poll instead of sleeping a fixed 40 ms: a slow runner needs longer than
    // that before the child process has exited.
    const status = async () => JSON.parse(await tools.get("get_background_task")!.execute({ task_id: id }, signal));
    await expect.poll(async () => (await status()).status, { timeout: 10_000 }).toBe("done");
    expect((await status()).output).toBe("bg-ok");
  });

  it("automatically moves a long-lived foreground command to the background", async () => {
    const { tools, signal } = await setup();
    const started = await tools.get("bash")!.execute({ command: "node -e 'setInterval(() => {}, 1000)'" }, signal);
    const id = started.match(/background task ([^ ]+)/)?.[1];
    expect(id).toBeTruthy();
    const status = JSON.parse(await tools.get("get_background_task")!.execute({ task_id: id }, signal));
    expect(status.status).toBe("running");
    await expect(tools.get("stop_background_task")!.execute({ task_id: id }, signal)).resolves.toContain("stopping");
  }, 20_000);

  it("waits for a finite command when the caller sets an explicit timeout", async () => {
    const { tools, signal } = await setup();
    const result = await tools.get("bash")!.execute({
      command: "node -e 'setTimeout(() => process.stdout.write(\"finished\"), 16000)'",
      timeout: 18,
    }, signal);
    expect(result).toBe("finished");
  }, 20_000);
});

describe("shell exit codes", () => {
  it("reports a non-zero exit as data instead of failing the tool", async () => {
    const { tools, signal } = await setup();
    // These all exit non-zero by design during ordinary work; treating them as
    // TOOL ERROR made the timeline look broken and misled the model.
    for (const [command, code] of [["grep -q needle nope.txt", 2], ["test -f missing.txt", 1], ["command -v nope-not-real", 1]]) {
      const result = await tools.get("bash")!.execute({ command }, signal);
      expect(result, command).toContain(`[exit code: ${code}]`);
    }
  });

  it("keeps the output alongside the exit code", async () => {
    const { tools, signal } = await setup();
    const result = await tools.get("bash")!.execute({ command: "printf 'some output'; exit 4" }, signal);
    expect(result).toContain("some output");
    expect(result).toContain("[exit code: 4]");
  });

  it("adds no marker for a successful command", async () => {
    const { tools, signal } = await setup();
    const result = await tools.get("bash")!.execute({ command: "printf clean" }, signal);
    expect(result).toBe("clean");
    expect(result).not.toContain("exit code");
  });

  it("still fails the tool when the command cannot run at all", async () => {
    const { tools, signal } = await setup();
    await expect(tools.get("bash")!.execute({ command: "sleep 5", timeout: 1 }, signal)).rejects.toThrow(/timed out/);
  });
});

it("includes refreshed diagnostics in edit results without losing the inline diff", async () => {
  const { tools, workspace, signal } = await setup();
  await writeFile(join(workspace, "tsconfig.json"), '{"compilerOptions":{"strict":true,"noLib":true}}');
  try {
    const broken = await tools.get("write_file")!.execute({ path: "src/a.ts", content: 'export const answer: number = "bad";\n' }, signal);
    expect(broken).toMatch(/^Edited src\/a.ts/);
    expect(broken).toContain('2322');
    expect(broken).toContain('export const answer: number = "bad";');
    const fixed = await tools.get("edit_file")!.execute({ path: "src/a.ts", old_text: '"bad"', new_text: "42" }, signal);
    expect(fixed).toContain("Diagnostics: no errors reported");
    expect(fixed).toContain("+1 -1");
  } finally { for (const tool of tools.values()) tool.close?.(); }
});
