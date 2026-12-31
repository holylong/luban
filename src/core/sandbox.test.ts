import { describe, expect, it } from "vitest";
import { assessShellCommand, defaultSandboxSettings, resolveSandboxBackend, restartConfirmationReason, shellCommandReview, shellPathTokens, wrapWithBackend } from "./sandbox.js";

const soft = defaultSandboxSettings();

describe("sandbox soft policy", () => {
  it("allows literal restart queries without exempting executable payloads", () => {
    for (const command of ["grep reboot history.log", "rg -n 'shutdown' log.txt", "printf '%s\\n' reboot", 'echo "reboot"']) {
      expect(assessShellCommand(command, "/tmp/ws", soft), command).toBeNull();
    }
    for (const command of ["grep reboot log; reboot", 'echo "$(reboot)"', "echo `reboot`", "rg --pre reboot log", "rg '--pre=reboot' log", "python3 - <<'PY'\nimport os; os.system('reboot')\nPY"]) {
      expect(assessShellCommand(command, "/tmp/ws", soft), command).toMatch(/blocked/);
    }
  });

  it("offers single-command restart approval only when every other rule permits execution", () => {
    for (const command of ["reboot", "ssh robot@host reboot", "python3 - <<'PY'\nclient.exec_command('reboot')\nPY"]) {
      expect(restartConfirmationReason(command, "/tmp/ws", soft)).toContain("仅可允许本次");
      expect(assessShellCommand(command, "/tmp/ws", soft, true)).toBeNull();
      expect(assessShellCommand(command, "/tmp/ws", soft)).toMatch(/blocked/);
    }
    for (const command of ["reboot; mkfs /dev/sda", "reboot; rm -rf /", "echo reboot > /etc/x"]) {
      expect(restartConfirmationReason(command, "/tmp/ws", soft)).toBeUndefined();
      expect(assessShellCommand(command, "/tmp/ws", soft, true)).toMatch(/blocked/);
    }
    expect(restartConfirmationReason("reboot", "/tmp/ws", { ...soft, mode: "strict" })).toBeUndefined();
    expect(assessShellCommand("reboot", "/tmp/ws", { ...soft, mode: "strict" }, true)).toMatch(/blocked/);
    expect(restartConfirmationReason("reboot", "/tmp/ws", { ...soft, denyPatterns: ["reboot"] })).toBeUndefined();
    expect(restartConfirmationReason("ssh robot@host reboot", "/tmp/ws", { ...soft, allowNetwork: false })).toBeUndefined();
  });

  it("offers review only for ordinary paths with a separate soft-shell opt-in", () => {
    const enabled = { ...soft, askOutsideShell: true };
    for (const command of ["cd .. && pwd", "cd ../另一个项目 && npm test", "git -C ../repo status", "cat /tmp/elsewhere/日记.txt", "node ../other/index.js", "printf ok > ../report.txt", 'cd "../project name"', String.raw`cd ..\sibling`, String.raw`type D:\other\file.txt`]) {
      expect(() => shellCommandReview(command, "/tmp/ws", { ...soft, allowOutsideWorkspace: true }), command).toThrow(/ask_outside_shell/);
      expect(shellCommandReview(command, "/tmp/ws", enabled), command).toMatchObject({ kind: "outside", reason: expect.stringContaining("工作区外") });
    }
    expect(shellCommandReview("cd ./src && npm test", "/tmp/ws", enabled)).toBeUndefined();
    for (const command of ["cat ../note ../.env", "cd .. && reboot", "rm -rf /tmp/out", "echo hi > /etc/test", "cat ../.ssh/config", "cp ../a .env"]) {
      expect(() => shellCommandReview(command, "/tmp/ws", enabled), command).toThrow(/blocked/);
    }
    for (const policy of [{ mode: "strict" }, { backend: "bwrap" }, { backend: "docker" }, { denyPatterns: ["cd"] }] satisfies Partial<typeof soft>[]) {
      expect(() => shellCommandReview("cd ..", "/tmp/ws", { ...enabled, ...policy })).toThrow(/blocked/);
    }
    expect(() => shellCommandReview("cd .. && curl https://example.org", "/tmp/ws", { ...enabled, allowNetwork: false })).toThrow(/network/);
  });

  it("blocks destructive host commands on linux and windows", () => {
    expect(assessShellCommand("rm -rf /", "/tmp/ws", soft)).toMatch(/blocked/);
    expect(assessShellCommand("rm -rf ~/docs", "/tmp/ws", soft)).toMatch(/blocked/);
    expect(assessShellCommand("mkfs.ext4 /dev/sda1", "/tmp/ws", soft)).toMatch(/blocked/);
    expect(assessShellCommand("format C:", "/tmp/ws", soft)).toMatch(/blocked/);
  });

  it("allows ordinary workspace builds", () => {
    expect(assessShellCommand("npm test -- --runInBand", "/tmp/ws", soft)).toBeNull();
    expect(assessShellCommand("git status --short", "/tmp/ws", soft)).toBeNull();
    expect(assessShellCommand("npm run build 2>&1 | head -n 50", "/tmp/ws", soft)).toBeNull();
  });

  it.skipIf(process.platform === "win32")("distinguishes a system program from a file operand in soft mode", () => {
    const enabled = { ...soft, askOutsideShell: true };
    for (const command of [
      "/usr/bin/python3 -V", "git status; /usr/bin/python3 -m pytest", "pwd\n/usr/bin/python3 - <<'PY'\nprint(123)\nPY",
      "cat src/data.json | /usr/bin/python3 -m json.tool", "cd src && '/usr/bin/node' check.js", "/bin/bash ./test.sh",
    ]) expect(shellCommandReview(command, "/tmp/ws", enabled), command).toBeUndefined();
    for (const command of [
      "cp x /usr/bin/python3", "ls /usr/bin", "cat '/usr/bin/python3'", "cat '/foo; /usr/bin/python3'", "cat 'x; /usr/bin/python3'",
      "/usr/bin/gcc /tmp/other.c", "/usr/bin/curl -o /tmp/other https://example.org", "/usr/bin/env /opt/app/run",
      "cat a \\; /usr/bin/python3", "cat x > /tmp/report", "/usr/bin/python3 /tmp/other.py", "/usr/bin/python3 ../secret.py",
      "/usr/bin/python3 -V && cat /usr/bin/python3", "/usr/bin/python3 -V | cat /etc/hosts", "/opt/bin/python3 -V",
      "cat x 2>&1 | /usr/bin/python3 /tmp/script.py", "cat /usr/bin/../bin/python3", "/usr/bin/python3; cd ..",
    ]) expect(shellCommandReview(command, "/tmp/ws", enabled), command).toMatchObject({ kind: "outside" });
    expect(() => shellCommandReview("/usr/bin/python3 .env", "/tmp/ws", enabled)).toThrow(/sensitive/);
    expect(() => shellCommandReview("/usr/bin/python3 -V", "/tmp/ws", { ...enabled, mode: "strict" })).toThrow(/blocked/);
    expect(() => shellCommandReview("/usr/bin/python3 -V", "/tmp/ws", { ...enabled, denyPatterns: ["/usr/bin/"] })).toThrow(/deny rule/);
    expect(() => shellCommandReview("/usr/bin/curl https://example.com", "/tmp/ws", { ...enabled, allowNetwork: false })).toThrow(/network/);
  });

  it.skipIf(process.platform === "win32")("distinguishes a literal grep/rg pattern from an input file, even with the same spelling", () => {
    const enabled = { ...soft, askOutsideShell: true };
    for (const command of [
      'grep -n "/api/v1" src/app.ts', "rg -n '/api/v1' src", "grep -rn -- /api/v1 src | head", "rg -e /api/v1 src",
      "cat routes | grep -F '/api/v1'", "grep /api/v1 src; rg /health src",
    ]) expect(shellCommandReview(command, "/tmp/ws", enabled), command).toBeUndefined();
    for (const command of [
      "grep foo /api/v1", "grep /api/v1 /api/v1", "rg -e foo /api/v1", "grep -f /tmp/patterns src", "rg --files /tmp/x", "grep /tmp/* src",
      "grep -m 1 foo /api/v1", "rg --pre /usr/bin/python3 pattern", "rg -r replacement pattern /tmp/in", "grep /api/v1 src > /tmp/out",
      "echo 'grep /api/v1' | cat /tmp/input", "grep /api/v1 src && cat /etc/hosts", 'grep "$(cat /tmp/in )" src',
    ]) expect(shellCommandReview(command, "/tmp/ws", enabled), command).toMatchObject({ kind: "outside" });
    expect(() => shellCommandReview("grep /api/v1 src", "/tmp/ws", { ...enabled, denyPatterns: ["/api/v1"] })).toThrow(/deny rule/);
  });

  it("blocks redirects outside the workspace while allowing /dev/null", () => {
    expect(assessShellCommand("echo hi > /etc/cron.d/x", "/tmp/ws", soft)).toMatch(/blocked/);
    expect(assessShellCommand("echo hi > /dev/null", "/tmp/ws", soft)).toBeNull();
    expect(assessShellCommand("rm /tmp/other/file", "/tmp/ws", { ...soft, allowOutsideWorkspace: false })).toMatch(/blocked/);
  });

  it("allows in-workspace relative paths that contain a separator", () => {
    // Regression: the escape check used to scan for "/" anywhere in the command,
    // so the "/" in an ordinary relative path looked absolute and `cp`, `mv`,
    // `mkdir` and `chmod` were rejected inside the workspace.
    for (const command of [
      "chmod +x ./scripts/build_lnk.sh",
      "chmod +x dist/cli.js",
      "chmod +x scripts/tui-smoke.py",
      "mkdir -p src/new/dir",
      "cp src/a.ts src/b.ts",
      "mv ./tmp.txt ./out.txt",
      "tee build.log",
      "grep -n foo src/app.ts",
    ]) {
      expect(assessShellCommand(command, "/tmp/ws", soft), command).toBeNull();
    }
  });

  it("still blocks writes that leave the workspace, relative or absolute", () => {
    for (const command of [
      "cp foo ../other/x",
      "chmod +x ../other/script.sh",
      "cp foo /etc/x",
      "echo hi > /tmp/x",
      "cp a.txt /usr/local/bin/x",
      "sh -c 'chmod +x /opt/x'",
      "bash -c \"cp a /etc/b\"",
      "cp --target=/etc/x .",
    ]) {
      expect(assessShellCommand(command, "/tmp/ws", soft), command).toMatch(/path escapes workspace/);
    }
  });

  it("never mistakes a URL path for a filesystem path", () => {
    // API work is full of `curl https://host/api/x`; the URL tail used to be
    // extracted as "/api/x" and judged as escaping the workspace.
    for (const command of [
      "curl -sS https://api.github.com/repos/o/r/releases",
      "curl -sS https://example.com/api/releases > rel.json",
      "curl -X POST 'https://example.com/api/releases' -d '{\"tag\":\"v1\"}'",
      "curl -sS --url=https://example.com/api/releases",
      "curl -sS -d '{\"redirect\":\"/api/releases\"}' https://example.com/x > out.json",
      "curl -sS -d '{\"path\": /api/releases}' https://example.com/x > out.json",
      "gh api /repos/o/r/releases",
    ]) {
      expect(assessShellCommand(command, "/tmp/ws", soft), command).toBeNull();
    }
  });

  it("keeps the shell restricted even when file tools can request outside paths", () => {
    for (const command of ["cat /etc/hosts", "grep -n localhost /etc/hosts", "cat '../notes'", "cat .env", "cat .ssh/id_rsa", "cp file ../other"]) {
      expect(assessShellCommand(command, "/tmp/ws", soft), command).toMatch(/blocked/);
      expect(assessShellCommand(command, "/tmp/ws", { ...soft, allowOutsideWorkspace: true }), command).toMatch(/blocked/);
    }
  });

  it("extracts path tokens from quoted sub-commands and assignments", () => {
    // Only path-like tokens are returned; a bare relative name resolves inside
    // the workspace and needs no check.
    expect(shellPathTokens("cp a /etc/b")).toEqual(["/etc/b"]);
    expect(shellPathTokens("sh -c 'chmod +x /opt/x'")).toEqual(["/opt/x"]);
    expect(shellPathTokens("cmd --out=/tmp/x")).toEqual(["/tmp/x"]);
    expect(shellPathTokens("./scripts/build_lnk.sh")).toEqual(["./scripts/build_lnk.sh"]);
    expect(shellPathTokens("cp ../outside/x dist/y")).toEqual(["../outside/x", "dist/y"]);
  });

  it("never scans heredoc bodies as shell arguments", () => {
    // Regression: the heredoc body was tokenized line by line, so Python
    // arithmetic `a = (3)/2` contributed "/2" and a `>` in prose looked like a
    // redirect. Writing any script with `cat > x.py << 'PYEOF'` failed with
    // "path escapes workspace: /".
    const nl = String.fromCharCode(10);
    for (const command of [
      `cat > pE.py << 'PYEOF'${nl}a = (3)/2${nl}b = 3/(2)${nl}print(a, b)${nl}PYEOF${nl}python3 pE.py; rm pE.py`,
      `cat > probe.py << PYEOF${nl}if a > b:${nl}    print(1/2)${nl}PYEOF${nl}python3 probe.py`,
      `cat > t.sh <<-HEREDOC${nl}\techo "x / y > z"${nl}HEREDOC${nl}bash t.sh`,
    ]) {
      expect(assessShellCommand(command, "/tmp/ws", soft), command).toBeNull();
    }
    // A heredoc written outside the workspace is still blocked.
    expect(assessShellCommand(`cat > /etc/x << 'PYEOF'${nl}a = 1${nl}PYEOF`, "/tmp/ws", soft)).toMatch(/blocked/);
  });

  it("does not treat 2>/dev/null as a write", () => {
    // Regression: `/>/` matched the `2>` in `2>/dev/null`, so a plain read of
    // an absolute path became "path escapes workspace".
    for (const command of [
      "grep -rn foo --include=*.py . 2>/dev/null | head -20",
      "cat ./notes 2>/dev/null",
      "ls ./src 2>/dev/null",
    ]) {
      expect(assessShellCommand(command, "/tmp/ws", soft), command).toBeNull();
    }
    expect(assessShellCommand("cat foo > /etc/x 2>/dev/null", "/tmp/ws", soft)).toMatch(/blocked/);
  });

  it("optionally blocks network egress", () => {
    const noNet = { ...soft, allowNetwork: false };
    expect(assessShellCommand("curl https://example.com", "/tmp/ws", noNet)).toMatch(/network/);
    expect(assessShellCommand("npm test", "/tmp/ws", noNet)).toBeNull();
  });

  it("honours custom deny patterns", () => {
    const custom = { ...soft, denyPatterns: ["kubectl.*prod"] };
    expect(assessShellCommand("kubectl delete -n prod", "/tmp/ws", custom)).toMatch(/deny rule/);
  });
});

describe("sandbox OS backends", () => {
  it("wraps bwrap with confinement flags and optional net cut", () => {
    const wrapped = wrapWithBackend("/bin/bash", ["-lc", "npm test"], "/tmp/ws",
      { ...soft, backend: "bwrap", allowNetwork: false });
    // bwrap may be absent here; resolveSandboxBackend decides. Force the shape instead:
    if (wrapped.executable === "bwrap") {
      expect(wrapped.args).toContain("--unshare-net");
      expect(wrapped.args).toContain("--die-with-parent");
      expect(wrapped.args).toContain("--tmpfs");
    } else {
      expect(wrapped).toEqual({ executable: "/bin/bash", args: ["-lc", "npm test"] });
    }
    expect(["bwrap", "docker", "none"]).toContain(resolveSandboxBackend({ ...soft, backend: "auto" }));
  });

  it("builds a docker invocation only with an explicit image", () => {
    const withoutImage = wrapWithBackend("/bin/bash", ["-lc", "x"], "/tmp/ws",
      { ...soft, backend: "docker", dockerImage: "" });
    expect(withoutImage.executable).toBe("/bin/bash");
    const strict = { ...soft, mode: "strict" as const, backend: "docker" as const, dockerImage: "" };
    expect(() => wrapWithBackend("/bin/bash", ["-lc", "x"], "/tmp/ws", strict)).toThrow(/not available/);
  });
});
