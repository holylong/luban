import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { isInside, sensitivePath } from "./paths.js";
import type { OutsidePolicy, SandboxSettings } from "./types.js";
export type { SandboxSettings } from "./types.js";

export function defaultSandboxSettings(): SandboxSettings {
  return { mode: "soft", allowNetwork: true, allowOutsideWorkspace: false, askOutsideShell: false, backend: "none", dockerImage: "", denyPatterns: [] };
}

/** Resolve the effective OS backend: auto prefers bwrap, then docker-with-image, else none. */
export function resolveSandboxBackend(sandbox: SandboxSettings): "bwrap" | "docker" | "none" {
  if (sandbox.backend === "bwrap") return sandboxBackendAvailable("bwrap") ? "bwrap" : "none";
  if (sandbox.backend === "docker") return sandbox.dockerImage && sandboxBackendAvailable("docker") ? "docker" : "none";
  if (sandbox.backend === "auto") {
    if (process.platform !== "win32" && sandboxBackendAvailable("bwrap")) return "bwrap";
    if (sandbox.dockerImage && sandboxBackendAvailable("docker")) return "docker";
    return "none";
  }
  return "none";
}

const DESTRUCTIVE_PATTERNS: RegExp[] = [
  /\brm\s+[^;|&]*-(?:r|f)[rf]*\s+(?:\/|~|\$HOME|\$env:)/i,
  /(^|[;|&])\s*rm\s+-rf?\s+\/\s*($|[;|&])/,
  /\bmkfs\b/i,
  /\bdd\s+[^;|&]*of=\/dev\//i,
  /:\(\)\s*\{\s*:\|\:&\s*\}\s*;/,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bformat\s+[a-z]:/i,
  /\brd\s+\/s\s+[a-z]:\\/i,
  /\bdel\s+\/f\s+\/s\s+[a-z]:\\/i,
  />\s*\/dev\/sd[a-z]/i,
];

const NETWORK_PATTERNS: RegExp[] = [
  /\bcurl\b/i,
  /\bwget\b/i,
  /\binvoke-webrequest\b/i,
  /\binvoke-restmethod\b/i,
  /\bnc\s+-/i,
  /\bnetcat\b/i,
  /\bssh\s+\S+@/i,
  /\bscp\s+/i,
  /\brsync\s+.*::/i,
  /\bftp\s+\S+/i,
];

const OUTSIDE_PATH = "blocked by sandbox: path escapes workspace";

const OUTSIDE_WRITE_PATTERNS: RegExp[] = [
  />\s*\/etc\//,
  />\s*\/usr\//,
  />\s*\/bin\//,
  />\s*\/sbin\//,
  />\s*\/boot\//,
  />\s*\/root\//,
  />\s*[A-Za-z]:\\Windows\\/i,
  />\s*[A-Za-z]:\\Program Files/i,
];

/**
 * Heredoc bodies are file content, not shell arguments. Without this, a
 * `cat > x.py << 'PYEOF' ... PYEOF` was scanned line by line, so Python
 * arithmetic (`a = (3)/2`) contributed a "/2" token and prose containing ">"
 * looked like a redirect, blocking the ordinary way of writing any script.
 */
export function stripHeredocs(command: string): string {
  return command.replace(/<<-?[ \t]*(["']?)(\w+)\1[\s\S]*?\n[ \t]*\2(?![\w])(?=$|[\s;|&()<>])/gu, " ");
}

/**
 * True when the command redirects stdout to a file. `2>` and `&>` merge the
 * error stream and `/dev/null` is not a file, so neither counts as a write;
 * the previous `/>/` test turned every `2>/dev/null` into "this command
 * writes", which then blocked plain reads of /etc or /proc paths.
 */
function hasOutputRedirect(command: string): boolean {
  for (const match of command.matchAll(/(^|[\s;&|(])(\d*|&)?>{1,2}[ \t]*(\S+)/gu)) {
    if (match[2] === "2" || match[2] === "&") continue;
    if (/^(?:\/dev\/null|NUL)$/i.test(match[3])) continue;
    return true;
  }
  return false;
}

/**
 * Path-like tokens in a shell command: quoted strings and bare words that are
 * absolute, start with `~`/`$HOME`, or contain a separator. Splits on the usual
 * shell metacharacters so `--out=/tmp/x` and `cp a b/c` both yield tokens.
 */
export function shellPathTokens(command: string): string[] {
  // A URL path is not a filesystem path. Without this, `curl https://host/api/x`
  // could contribute "/api/x" and be judged as escaping the workspace, which is
  // exactly what an API-calling task does constantly.
  const masked = command.replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`;|&)]*/gu, " ");
  const words = masked.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s;|&()<>]+/gu) ?? [];
  const tokens: string[] = [];
  for (const word of words) {
    const quoted = /^["']/u.test(word);
    const token = word.replace(/^["']|["']$/gu, "");
    if (!token) continue;
    // A quoted argument can wrap a whole sub-command (`sh -c 'cp a /etc/b'`), so
    // its inside is split again; otherwise an absolute path hidden there would
    // be resolved as a harmless relative one.
    for (const piece of token.split(/[\s=]+/u)) {
      if (!piece) continue;
      // Include Unicode names, Windows drives and backslashes. Ignore fragments
      // of structured data such as JSON bodies, not a quoted parent path.
      if (!/^(?:[a-z]:)?[\p{L}\p{M}\p{N}_./\\~$@%+*?\-]+$/iu.test(piece)) continue;
      const absolute = /^(?:[A-Za-z]:[\\/]|[\\/]|~|\$HOME|%USERPROFILE%)/iu.test(piece);
      const relative = /[\\/]/u.test(piece);
      const climbs = /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(piece);
      if (absolute || (relative && !quoted) || climbs) tokens.push(piece);
    }
  }
  return tokens;
}

// Only a command word may name a system executable. Never allowlist a whole
// directory: e.g. `cp x /usr/bin/python3` still has an outside operand.
const SYSTEM_PROGRAM = /^\/(?:usr\/)?bin\/(?:python[23]?(?:\.\d+)?|node|npm|npx|git|bash|sh|env|grep|rg|sed|awk|cat|head|tail|ls|find|make|cmake|gcc|g\+\+|clang\+\+|clang|curl|wget|printf|echo|sort|wc|xargs|tee|tar|date|timeout|pwd|uname)$/u;

/** Mask data only in unambiguous argument positions, never in the command we
 * execute or pass through deny, credential, redirect and network checks. The
 * sticky scanner stops at shell syntax it doesn't understand; in particular
 * a separator in a quote, substitution or escaped word isn't a command start. */
function softPathScan(command: string): string {
  if (!/\/(?:usr\/)?bin\/|\b(?:grep|rg)\b/u.test(command)) return command;
  const words = /[ \t]+|&&|\|\||[;|\n]|\d*(?:>>?|<)(?:&\d+)?|(?:[^\s"'`$\\#;&|<>()]|'[^']*'|"(?:\\[^\r\n]|[^"\\`$])*")+/gyu;
  let position: "program" | "grep" | "rg" | "pattern" | "args" = "program";
  let result = "", start = 0;
  for (const match of command.matchAll(words)) {
    const word = match[0];
    if (/^[ \t]/u.test(word)) continue;
    if (/^[;|\n&]/u.test(word)) { position = "program"; continue; }
    if (/^\d*[<>]/u.test(word)) { position = "args"; continue; }
    const end = match.index + word.length;
    if (end < command.length && !/[ \t\n;&|<>]/u.test(command[end]!)) break;
    const literal = word.replace(/^'([^']*)'$|^"([^"]*)"$/u, "$1$2");
    let replacement: string | undefined;
    if (position === "program") {
      if (SYSTEM_PROGRAM.test(literal)) replacement = literal.slice(literal.lastIndexOf("/") + 1);
      const program = replacement ?? literal;
      position = program === "grep" || program === "rg" ? program : "args";
    } else if (position !== "args") {
      // Only flags known not to take a value. In particular -f names a file,
      // -m takes a count, and rg -r takes a replacement, not a search term.
      if (position !== "pattern" && literal.startsWith("-")) {
        if (["--", "-e", "--regexp"].includes(literal)) position = "pattern";
        else if (!(position === "grep" ? /^-[inwFvslchrRE]+$/u : /^-[inwFvslch]+$/u).test(literal)) position = "args";
        continue;
      }
      // Unquoted globs may expand to a pattern *and* input files.
      if (/^\/[\p{L}\p{N}_./@%+-]+$/u.test(literal)) replacement = "PATTERN";
      position = "args";
    }
    if (replacement !== undefined) {
      result += command.slice(start, match.index) + replacement;
      start = end;
    }
  }
  return result + command.slice(start);
}

/** Best-effort static assessment. Returns a block reason, or null when allowed. */
export function assessShellCommand(command: string, workspace: string, sandbox: SandboxSettings, confirmedRestart = false): string | null {
  const trimmed = command.trim();
  if (!trimmed) return "command is empty";
  if (sandbox.mode === "off") return null;
  for (const pattern of DESTRUCTIVE_PATTERNS) {
    if (pattern.source === "\\breboot\\b" || pattern.source === "\\bshutdown\\b") {
      // Only complete, simple literal queries are exempt. Never strip script
      // bodies, substitutions or remote payloads: those may execute commands.
      const literalQuery = /^(?:grep|rg|echo|printf)(?:[ \t]+(?:-[nirlwFvsch]+|[a-zA-Z0-9_./:%=,@+][a-zA-Z0-9_./:%=,@+\-]*|'[^'\r\n]*'|"[^"$`\\\r\n]*"))*[ \t]*$/u.test(trimmed)
        && !/(?:^|[ \t])['"]--/u.test(trimmed);
      if (literalQuery || (confirmedRestart && sandbox.mode === "soft")) continue;
    }
    if (pattern.test(trimmed)) return `blocked by sandbox: destructive pattern matched (${pattern.source.slice(0, 48)}…)`;
  }
  for (const raw of sandbox.denyPatterns) {
    try {
      if (new RegExp(raw, "i").test(trimmed)) return `blocked by sandbox deny rule: ${raw}`;
    } catch {
      if (trimmed.toLowerCase().includes(String(raw).toLowerCase())) return `blocked by sandbox deny rule: ${raw}`;
    }
  }
  if (!sandbox.allowNetwork) {
    for (const pattern of NETWORK_PATTERNS) {
      if (pattern.test(trimmed)) return `blocked by sandbox: network access is disabled (matched ${pattern.source.slice(0, 32)}…)`;
    }
  }
  // A one-call file grant does not grant shell access. This static check can
  // only recognize literal paths; it is not a substitute for OS isolation.
  {
    // Do not mistake text inside a heredoc for shell arguments.
    const stripped = stripHeredocs(trimmed);
    if (stripped.split(/[\s"'`;|&()<>=]+/u).some(word => sensitivePath(word))) {
      return "blocked by sandbox: sensitive file";
    }
    const writes = hasOutputRedirect(stripped);
    for (const pattern of OUTSIDE_WRITE_PATTERNS) {
      if (pattern.test(stripped)) return "blocked by sandbox: redirect outside the workspace is not allowed";
    }
    // Path tokens that resolve outside the workspace root.
    //
    // Every token is resolved against the workspace, so a relative path that
    // climbs out with ".." is caught just like an absolute one. The previous
    // version scanned for a "/" anywhere in the command, which made the "/" in
    // an ordinary relative path ("./build.sh", "dist/cli.js") look like an
    // absolute path and rejected `cp`, `mv`, `mkdir` and `chmod` inside the
    // workspace. Anchoring the scan to token boundaries alone would have lost
    // the "../outside" case, so tokens are parsed and resolved instead.
    const root = resolve(workspace);
    const usesFiles = writes || /\b(cat|less|more|head|tail|grep|rg|find|ls|sed|awk|source|cd|pushd|rm|mv|cp|tee|chmod|chown|mkdir|rmdir|del|move|copy|dir|type|touch|stat|install|tar|diff|git|node|python\d*|bash|sh|npm|pnpm|yarn|make)\b/i.test(stripped);
    const scan = sandbox.mode === "soft" && process.platform !== "win32" ? softPathScan(stripped) : stripped;
    for (const token of shellPathTokens(scan)) {
      if (/^\/dev\/null$/i.test(token) || /^NUL$/i.test(token)) continue;
      if (/^(?:~|\$HOME|%USERPROFILE%)/iu.test(token)) return OUTSIDE_PATH;
      const path = token.replaceAll("\\", "/");
      const drive = /^[a-z]:\//iu.test(path);
      if ((drive && process.platform !== "win32") || !isInside(root, resolve(root, path))) {
        // Bare API routes (e.g. `gh api /repos/...`) aren't local files.
        if (usesFiles || scan !== stripped || drive || path.startsWith("//") || !path.startsWith("/") || stripped.startsWith(token)) {
          return `${OUTSIDE_PATH}: ${token}`;
        }
      }
    }
  }
  return null;
}

/** A restart grant cannot also authorize an outside path or override a hard denial. */
export function restartConfirmationReason(command: string, workspace: string, sandbox: SandboxSettings): string | undefined {
  if (sandbox.mode !== "soft") return undefined;
  const blocked = assessShellCommand(command, workspace, sandbox);
  if (!blocked || !/reboot|shutdown/u.test(blocked) || assessShellCommand(command, workspace, sandbox, true)) return undefined;
  return "命令包含重启或关机操作，可能影响本机或远程设备。请核对完整命令和目标；仅可允许本次执行。";
}

export function canReviewOutsideShell(sandbox: SandboxSettings): boolean {
  return sandbox.askOutsideShell === true && sandbox.mode === "soft"
    && (sandbox.backend === "none" || (sandbox.backend === "auto" && resolveSandboxBackend(sandbox) === "none"));
}

/** Shell review needs the checker on. Never downgrade strict mode or detach
 * an OS backend, and don't mutate a running task when previewing a choice. */
export function withOutsidePolicy(sandbox: SandboxSettings, policy: OutsidePolicy): SandboxSettings {
  const askOutsideShell = policy === "shell" || policy === "both";
  return {
    ...sandbox,
    mode: askOutsideShell && sandbox.mode === "off" ? "soft" : sandbox.mode,
    allowOutsideWorkspace: policy === "files" || policy === "both",
    askOutsideShell,
  };
}

export function effectiveOutsidePolicy(sandbox: SandboxSettings): OutsidePolicy {
  const shell = canReviewOutsideShell(sandbox);
  return sandbox.allowOutsideWorkspace ? (shell ? "both" : "files") : (shell ? "shell" : "off");
}

/** Re-evaluate before spawning, even for direct tool calls. Don't offer a
 * normal tool approval for hard denials that can never be granted. */
export function shellCommandReview(command: string, workspace: string, sandbox: SandboxSettings) {
  const blocked = assessShellCommand(command, workspace, sandbox);
  if (!blocked) return;
  if (blocked.startsWith(OUTSIDE_PATH)) {
    if (canReviewOutsideShell(sandbox)) {
      return { kind: "outside" as const, reason: "命令将访问工作区外路径，可能修改外部文件或将结果发给模型。请核对完整命令和目标；仅可允许本次执行。" };
    }
    throw new Error(`${blocked} (outside commands require sandbox.ask_outside_shell in soft mode without OS isolation; see /permissions or Desktop「默认设置」)`);
  }
  const reason = restartConfirmationReason(command, workspace, sandbox);
  if (reason) return { kind: "restart" as const, reason };
  throw new Error(blocked);
}

export function sandboxBackendAvailable(backend: SandboxSettings["backend"]): boolean {
  if (backend === "bwrap") return existsSync("/usr/bin/bwrap") || existsSync("/bin/bwrap");
  if (backend === "docker") return existsSync("/usr/bin/docker") || existsSync("/usr/local/bin/docker");
  return false;
}

/** Wrap a shell command in an OS backend when one is explicitly configured and present. */
export function wrapWithBackend(
  executable: string,
  args: string[],
  workspace: string,
  sandbox: SandboxSettings,
): { executable: string; args: string[] } {
  const effective = sandbox.backend === "none" ? "none" : resolveSandboxBackend(sandbox);
  if (effective === "none") {
    if ((sandbox.backend === "bwrap" || sandbox.backend === "docker") && sandbox.mode === "strict") {
      throw new Error(`sandbox backend ${sandbox.backend} is not available`);
    }
    if (sandbox.backend === "auto" && sandbox.mode === "strict" && !sandboxBackendAvailable("bwrap") && !(sandbox.dockerImage && sandboxBackendAvailable("docker"))) {
      throw new Error("sandbox backend auto found neither bwrap nor docker; install bubblewrap or configure a docker image");
    }
    return { executable, args };
  }
  if (effective === "bwrap" && process.platform !== "win32") {
    // Real confinement: workspace RW; toolchain/CA certs read-only; fresh /tmp,
    // /proc, /dev; new pid/ipc/uts namespaces; network cut only when disallowed.
    // Host $HOME is NOT bound: tools must live in the workspace or /usr.
    const net = sandbox.allowNetwork ? [] : ["--unshare-net"];
    const roBind = (src: string, dest = src) => (existsSync(src) ? ["--ro-bind", src, dest] : []);
    return {
      executable: "bwrap",
      args: [
        ...roBind("/usr"), ...roBind("/bin"), ...roBind("/lib"), ...roBind("/lib64"),
        ...roBind("/opt"), ...roBind("/etc"), ...roBind("/run/ca-certificates"),
        "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
        "--bind", workspace, workspace, "--chdir", workspace,
        "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", ...net,
        "--", executable, ...args,
      ],
    };
  }
  if (effective === "docker" && sandbox.dockerImage) {
    const net = sandbox.allowNetwork ? [] : ["--network", "none"];
    return {
      executable: "docker",
      args: ["run", "--rm", "-v", `${workspace}:${workspace}`, "-w", workspace, ...net, sandbox.dockerImage, executable, ...args],
    };
  }
  return { executable, args };
}
