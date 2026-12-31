/* Version checking and self-installation for every luban front end.
 *
 * GitHub Releases answers the only question that matters — "for my platform, is
 * there something newer, and what do I download?" — and this module is the only
 * place that asks it. The terminal, the local web UI, the desktop app and
 * Creator all go through `checkForUpdate` / `downloadUpdate` / `installUpdate`,
 * so a user who turns checking off (or skips one version) sees that decision
 * honoured everywhere instead of in one surface out of four.
 *
 * Releases used to be mirrored on a luban-hosted release server as well. That
 * host was retired: every installer now comes off the release page itself, so
 * there is no base URL to configure, no manifest to keep in sync, and no way for
 * a stale manifest to claim "已是最新" while the release page shows newer.
 *
 * Download and verify before installing. Portable Unix bundles are swapped by
 * a detached script after exit; native installers handle their own file copies.
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync, type StdioOptions } from "node:child_process";
import { chmodSync, createWriteStream, existsSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** Which independently packaged product is asking. */
export type UpdateKind = "cli" | "desktop" | "desktop-dsh" | "creator" | "soul";

export interface UpdateArtifact {
  version: string;
  publishedAt: string;
  notes: string;
  file: string;
  /**
   * Where the bytes are: the absolute `https://…` URL GitHub serves the asset
   * from. Assets are read straight off the release page, so a download never
   * depends on a second host agreeing with a manifest.
   */
  url: string;
  sha256: string;
  size: number;
  kind: UpdateKind;
  platform: string;
  arch: string;
}

export type UpdateStatus =
  /** A newer build for this platform exists. */
  | "available"
  /** Running the newest build (or a newer one, e.g. a local build). */
  | "current"
  /** GitHub carries a newer version but ships nothing for this triple. */
  | "no-build"
  /** The user asked not to be reminded about exactly this version. */
  | "skipped"
  /** Checking is turned off in config. */
  | "disabled"
  /** GitHub could not be reached or answered nonsense. */
  | "unreachable";

export interface UpdateCheck {
  status: UpdateStatus;
  current: string;
  /** Newest published version, whatever it ships. */
  latest?: string;
  /** The build for this platform, when there is one. */
  artifact?: UpdateArtifact;
  /** Why the check did not produce a version, for `--json` and notices. */
  reason?: string;
}

export interface CheckOptions {
  currentVersion: string;
  kind?: UpdateKind;
  /** Version the user asked not to be reminded about. */
  skippedVersion?: string;
  platform?: string;
  arch?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** `owner/repo` the releases live in; defaults to the public project. */
  githubRepo?: string;
}

const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/u;

/** `2.7.12` -> `[2, 7, 12]`; anything else is `undefined`. */
export function parseVersionText(value: string): [number, number, number] | undefined {
  const match = VERSION.exec(String(value ?? "").trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/**
 * Numeric comparison of two `MAJOR.MINOR.PATCH` versions.
 *
 * Not semver on purpose: luban's versions are plain triples and a `-rc1` suffix
 * must not sort above the release it precedes. Unparseable input sorts lowest.
 */
export function compareVersions(left: string, right: string): number {
  const a = parseVersionText(left) ?? [0, 0, 0];
  const b = parseVersionText(right) ?? [0, 0, 0];
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
  }
  return 0;
}

export function isNewer(candidate: string, current: string): boolean {
  return compareVersions(candidate, current) > 0;
}

/**
 * Which product is running.
 *
 * Electron sets `LUBAN_UPDATE_KIND` before it hands control to this module; a
 * plain terminal run is the CLI bundle.
 */
export function currentKind(env: NodeJS.ProcessEnv = process.env): UpdateKind {
  const declared = String(env.LUBAN_UPDATE_KIND ?? "").trim().toLowerCase();
  return declared === "desktop" || declared === "desktop-dsh" || declared === "creator" || declared === "soul" ? declared : "cli";
}

/**
 * May a client contact the release server on its own?
 *
 * `LUBAN_NO_UPDATE_CHECK=1` is the hard off switch (CI, air-gapped machines),
 * and the test runner stays quiet unless a test opts in — otherwise every TUI
 * test would fire a real request and wait on its timeout.
 */
export function startupCheckAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.LUBAN_NO_UPDATE_CHECK === "1") return false;
  if (env.VITEST && env.LUBAN_UPDATE_CHECK !== "1") return false;
  return true;
}

/**
 * Ask GitHub. Never throws: every failure is a status the caller can show or
 * ignore, because a version check must never block a startup.
 */
export async function checkForUpdate(options: CheckOptions): Promise<UpdateCheck> {
  const current = options.currentVersion;
  if (!current) return { status: "unreachable", current, reason: "unknown local version" };
  const check = await checkGithubReleases(options);
  return check ?? { status: "unreachable", current, reason: "GitHub Releases unreachable" };
}

/**
 * A release body is written for the release page, where scrolling is free. The
 * desktop upgrade prompt is a native message box: it has no scroll area, and a
 * 4 KB body (changelog plus the per-platform file list) grew it past the bottom
 * of the screen. Keep the first section and a few hundred characters; the rest
 * lives behind the release page.
 */
export function summarizeReleaseNotes(notes: string | undefined, limit = 420): string {
  const flat = (notes ?? "").replace(/\r\n/gu, "\n").trim();
  if (!flat) return "";
  const lines = flat.split("\n");
  const heading = lines.findIndex(line => /^#+\s/iu.test(line));
  let body = lines;
  if (heading >= 0) {
    body = [];
    for (const line of lines.slice(heading + 1)) {
      if (/^#+\s/iu.test(line)) break;
      body.push(line);
    }
    // "## 标题" alone (or an empty first section) says nothing; fall back to the
    // whole body rather than showing a blank dialog.
    if (!body.join("").trim()) body = lines;
  }
  const text = body.join("\n").trim();
  if (text.length <= limit) return text;
  const head = text.slice(0, limit);
  const cut = head.lastIndexOf("\n");
  return `${(cut > limit / 2 ? head.slice(0, cut) : head).trimEnd()}…`;
}

/** Where releases are published; `LUBAN_GITHUB_REPO` overrides it for forks. */
export const DEFAULT_GITHUB_REPO = "holylong/luban";

function isDesktop(kind: UpdateKind): boolean {
  return kind === "desktop" || kind === "desktop-dsh";
}

/**
 * File names a GitHub release is expected to carry for one triple.
 *
 * Windows publishes both formats, but a portable ZIP cannot upgrade an
 * installed Desktop. Wait for its own setup even during a partial upload.
 */
export function githubAssetNames(kind: UpdateKind, platform: string, arch: string, version: string): string[] {
  if (platform === "darwin") {
    return kind === "cli"
      ? [`luban-cli-${version}-mac-${arch}.zip`]
      : [`luban-${kind}-${version}-mac-${arch}.dmg`, `luban-${kind}-${version}-mac-${arch}.zip`];
  }
  if (platform === "win32") {
    const suffix = isDesktop(kind) ? "-setup.exe" : ".zip";
    return [`luban-${kind}-${version}-win-${arch}${suffix}`];
  }
  if (platform === "linux") return [`luban-${kind}_${version}_${arch === "x64" ? "amd64" : arch}.deb`];
  return [];
}

/**
 * Read the newest release from GitHub.
 *
 * `undefined` means "GitHub could not answer", which `checkForUpdate` reports
 * as unreachable; a release without a build for this triple is reported as
 * `no-build`, not as an error.
 */
async function checkGithubReleases(options: CheckOptions): Promise<UpdateCheck | undefined> {
  const current = options.currentVersion;
  const fetchImpl = options.fetchImpl ?? fetch;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const kind = options.kind ?? currentKind();
  const repo = (options.githubRepo ?? process.env.LUBAN_GITHUB_REPO ?? DEFAULT_GITHUB_REPO).trim();
  if (!repo) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1_000, options.timeoutMs ?? 8_000));
  let body: unknown;
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { accept: "application/vnd.github+json", "user-agent": `luban/${current}` },
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    body = await response.json();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }

  const record = (body ?? {}) as Record<string, unknown>;
  const tag = typeof record.tag_name === "string" ? record.tag_name.trim().replace(/^v/iu, "") : "";
  const version = parseVersionText(tag) ? tag : "";
  if (!version) return undefined;
  const assets = Array.isArray(record.assets) ? (record.assets as Record<string, unknown>[]) : [];
  const artifact = readGithubArtifact(assets, { kind, platform, arch, version, notes: record.body, publishedAt: record.published_at });
  if (!artifact) {
    return isNewer(version, current)
      ? { status: "no-build", current, latest: version, reason: `no ${kind} build for ${platform}-${arch} in ${version}` }
      : { status: "current", current, latest: version };
  }
  if (options.skippedVersion && artifact.version === options.skippedVersion && isNewer(artifact.version, current)) {
    return { status: "skipped", current, latest: version, artifact };
  }
  if (isNewer(artifact.version, current)) return { status: "available", current, latest: version, artifact };
  return { status: "current", current, latest: version, artifact };
}

/**
 * The matching asset, with the digest GitHub publishes for it.
 *
 * An asset without a sha256 digest is skipped: the downloader proves the bytes
 * against that digest, so an unverified mirror entry is worse than no upgrade.
 */
function readGithubArtifact(
  assets: Record<string, unknown>[],
  want: { kind: UpdateKind; platform: string; arch: string; version: string; notes: unknown; publishedAt: unknown },
): UpdateArtifact | undefined {
  const wanted = githubAssetNames(want.kind, want.platform, want.arch, want.version);
  for (const name of wanted) {
    const row = assets.find(asset => asset && asset.name === name);
    if (!row) continue;
    const url = typeof row.browser_download_url === "string" ? row.browser_download_url : "";
    const digest = typeof row.digest === "string" ? row.digest.trim().toLowerCase() : "";
    const sha256 = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : "";
    const size = Number(row.size);
    if (!/^https:\/\//iu.test(url) || !/^[0-9a-f]{64}$/u.test(sha256) || !Number.isSafeInteger(size) || size <= 0) continue;
    return {
      version: want.version,
      publishedAt: typeof want.publishedAt === "string" ? want.publishedAt : "",
      notes: typeof want.notes === "string" ? want.notes.slice(0, 8_000) : "",
      file: name,
      url,
      sha256,
      size,
      kind: want.kind,
      platform: want.platform,
      arch: want.arch,
    };
  }
  return undefined;
}

export interface DownloadOptions {
  /** Directory to keep the file in; defaults to `<home>/updates`. */
  directory?: string;
  home?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onProgress?: (received: number, total: number) => void;
  signal?: AbortSignal;
}

export class UpdateError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
    this.name = "UpdateError";
  }
}

/**
 * Download one artifact and prove it is the one the release described.
 *
 * Bytes land in `<file>.part` and are renamed only after the size and sha256
 * match, so an interrupted download can never be mistaken for an installer.
 */
export async function downloadUpdate(artifact: UpdateArtifact, options: DownloadOptions = {}): Promise<string> {
  const url = artifact.url;
  if (!/^https:\/\//iu.test(url)) throw new UpdateError(`下载地址不是 https：${url}`, url);
  const directory = options.directory ?? join(options.home ?? resolve(process.env.LUBAN_HOME || join(homedir(), ".luban")), "updates");
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const target = join(directory, basename(artifact.file));
  const partial = `${target}.part`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(30_000, options.timeoutMs ?? 10 * 60_000));
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok || !response.body) throw new UpdateError(`下载失败（HTTP ${response.status}）`, url);
    const hash = createHash("sha256");
    let received = 0;
    const sink = createWriteStream(partial, { mode: 0o644 });
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.length) continue;
        received += value.length;
        hash.update(value);
        if (!sink.write(value)) await new Promise<void>((resolveDrain) => sink.once("drain", () => resolveDrain()));
        options.onProgress?.(received, artifact.size);
      }
    } finally {
      await new Promise<void>((resolveClose, rejectClose) => {
        sink.end((error?: Error | null) => (error ? rejectClose(error) : resolveClose()));
      });
    }
    const digest = hash.digest("hex");
    if (received !== artifact.size) {
      throw new UpdateError(`下载不完整：${received} 字节，应为 ${artifact.size}`);
    }
    if (digest !== artifact.sha256) {
      throw new UpdateError(`校验失败：sha256 ${digest.slice(0, 12)}…，应为 ${artifact.sha256.slice(0, 12)}…`);
    }
    rmSync(target, { force: true });
    await rename(partial, target);
    return target;
  } catch (error) {
    await rm(partial, { force: true });
    if (error instanceof UpdateError) throw error;
    if (error instanceof Error && error.name === "AbortError") throw new UpdateError("下载已取消");
    throw new UpdateError(error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export interface InstallResult {
  ok: boolean;
  /** Where the new build ends up. */
  target?: string;
  /** `relaunch` means a script reopens the app; `manual` means the user does. */
  restart: "relaunch" | "manual";
  /** A Windows wizard was opened; installation is not finished yet. */
  installerLaunched?: boolean;
  reason?: string;
}

/**
 * The folder a CLI bundle was unpacked into, or `undefined` in a source
 * checkout.
 *
 * A luban-cli zip is `<root>/{luban,node,app/}`; only that layout can be
 * replaced safely. Running `dist/cli.js` from a git checkout must never try to
 * rewrite the checkout, so no root is reported there.
 */
export function cliInstallRoot(start = import.meta.url): string | undefined {
  let path: string;
  try {
    path = realpathSync(start.startsWith("file:") ? new URL(start) : start);
  } catch {
    return undefined;
  }
  let directory = statSync(path).isDirectory() ? path : dirname(path);
  for (let depth = 0; depth < 6; depth += 1) {
    const hasLauncher = existsSync(join(directory, "luban")) || existsSync(join(directory, "luban.cmd"));
    if (hasLauncher && existsSync(join(directory, "app")) && (existsSync(join(directory, "node")) || existsSync(join(directory, "node.exe")))) {
      return directory;
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return undefined;
}

/** The running `.app` bundle on macOS, when there is one. */
export function appBundlePath(env: NodeJS.ProcessEnv = process.env, execPath = process.execPath): string | undefined {
  if (env.LUBAN_APP_BUNDLE) return env.LUBAN_APP_BUNDLE;
  if (process.platform !== "darwin") return undefined;
  const marker = execPath.indexOf(".app/");
  return marker > 0 ? execPath.slice(0, marker + 4) : undefined;
}

/** macOS bundle name per product; also the default `/Applications` target. */
type AppKind = Exclude<UpdateKind, "cli">;
const BUNDLE_NAME: Record<AppKind, string> = {
  desktop: "luban.app", "desktop-dsh": "luban Desktop DSH.app", creator: "Creator.app", soul: "Soul.app",
};

function quote(value: string): string {
  if (value.includes("'")) throw new UpdateError(`路径里含有单引号，无法自动替换：${value}`);
  return `'${value}'`;
}

/**
 * Replace paths after this process exits.
 *
 * The script is written to a temp file and started detached, so quitting luban
 * does not kill the one process that is still finishing the upgrade. It waits
 * on the caller's PID rather than sleeping a guessed amount of time.
 */
export async function deferredReplace(
  steps: { from: string; to: string }[],
  options: { waitForPid?: number; reopen?: string; home?: string } = {},
): Promise<string> {
  const pid = options.waitForPid ?? process.pid;
  const directory = join(options.home ?? resolve(process.env.LUBAN_HOME || join(homedir(), ".luban")), "updates");
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const script = join(directory, `install-${Date.now()}.sh`);
  const lines = [
    "#!/bin/sh",
    "# Written by luban: swap in a downloaded build once the old process is gone.",
    `for _ in $(seq 1 600); do kill -0 ${pid} 2>/dev/null || break; sleep 0.1; done`,
    "sleep 0.2",
  ];
  for (const step of steps) {
    lines.push(`rm -rf ${quote(`${step.to}.old`)}`);
    lines.push(`if [ -e ${quote(step.to)} ]; then mv ${quote(step.to)} ${quote(`${step.to}.old`)}; fi`);
    lines.push(`mv ${quote(step.from)} ${quote(step.to)}`);
    lines.push(`rm -rf ${quote(`${step.to}.old`)}`);
  }
  if (options.reopen) lines.push(`open ${quote(options.reopen)} >/dev/null 2>&1 &`);
  lines.push(`rm -f ${quote(script)}`);
  await writeFile(script, `${lines.join("\n")}\n`, { mode: 0o755 });
  chmodSync(script, 0o755);
  const child = spawn("/bin/sh", [script], { detached: true, stdio: "ignore" });
  child.unref();
  return script;
}

function run(command: string, args: string[], cwd?: string): { ok: boolean; output: string } {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 10 * 60_000 });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return { ok: result.status === 0, output };
}

/** Human name of a platform, for messages that used to say "macOS" on Linux. */
export function platformLabel(platform: string): string {
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  if (platform === "win32") return "Windows";
  return platform;
}

/** What actually performs an upgrade on this machine for this file. */
export type InstallerStep = "portable" | "deb" | "dmg" | "setup" | "unsupported";

/**
 * Pick the installer from the platform and the file itself.
 *
 * Deciding on `kind` alone is what put a macOS dmg message in front of Linux
 * users: "not a CLI bundle" used to mean "dmg" no matter what the file was. The
 * choice belongs to the package format the platform ships.
 */
export function installStep(kind: UpdateKind, platform: string, archivePath: string): InstallerStep {
  const name = archivePath.toLowerCase();
  // A CLI bundle zip is portable: unzip next to the current folder, swap once
  // this process exits. That layout is the same on every Unix.
  if (kind === "cli" && name.endsWith(".zip")) return "portable";
  if (platform === "win32" && isDesktop(kind) && name.endsWith("-setup.exe")) return "setup";
  if (platform === "linux") return name.endsWith(".deb") ? "deb" : "unsupported";
  if (platform === "darwin") return name.endsWith(".dmg") ? "dmg" : "unsupported";
  return "unsupported";
}

/** Why this file cannot be installed here, in terms of the file and the system. */
function unsupportedInstall(platform: string, archivePath: string): UpdateError {
  const name = basename(archivePath);
  const lower = name.toLowerCase();
  const owner = lower.endsWith(".dmg") ? "macOS" : lower.endsWith(".exe") ? "Windows" : lower.endsWith(".deb") ? "Linux" : "";
  if (owner && owner !== platformLabel(platform)) {
    return new UpdateError(
      `${name} 是 ${owner} 的安装包，当前系统是 ${platformLabel(platform)}`,
      `已下载到 ${archivePath}，本机用不上；请重新检查更新，获取 ${platformLabel(platform)} 的安装包`,
    );
  }
  if (platform === "win32") {
    return new UpdateError(
      `Windows 上还不能自动安装 ${name}`,
      "请重新检查更新，获取对应版本的 Windows 安装包（-setup.exe）",
    );
  }
  return new UpdateError(
    `${platformLabel(platform)} 上还不能自动安装 ${name}`,
    `安装包已下载到 ${archivePath}，请手动安装`,
  );
}

/**
 * Install a downloaded build.
 *
 * Only Electron supplies the Windows opener. A terminal or web server must
 * not start a GUI executable just because it inherited LUBAN_UPDATE_KIND.
 */
export async function installUpdate(
  artifact: UpdateArtifact,
  archivePath: string,
  options: {
    waitForPid?: number; home?: string; kind?: UpdateKind; root?: string;
    /** Electron shell.openPath resolves to an empty string on success. */
    openWindowsSetup?: (path: string) => Promise<string>;
  } = {},
): Promise<InstallResult> {
  const kind = options.kind ?? artifact.kind ?? currentKind();
  const platform = process.platform;
  const step = installStep(kind, platform, archivePath);
  if (step === "setup") {
    // Bind the executable to the release, edition and architecture we checked.
    const expected = githubAssetNames(kind, platform, process.arch, artifact.version);
    if (artifact.kind !== kind || artifact.platform !== platform || artifact.arch !== process.arch ||
        artifact.file !== basename(archivePath) || !expected.includes(artifact.file)) {
      throw new UpdateError("安装包与当前 Windows 桌面版本不匹配，请重新检查更新");
    }
    const hint = `请退出 luban 后双击安装包：\n${archivePath}`;
    if (!options.openWindowsSetup) throw new UpdateError(`无法自动启动安装向导。${hint}`);
    try {
      const error = await options.openWindowsSetup(archivePath);
      if (error) throw new Error(error);
    } catch (error) {
      throw new UpdateError(`无法打开 Windows 安装向导：${error instanceof Error ? error.message : String(error)}`, hint);
    }
    return { ok: true, target: archivePath, restart: "manual", installerLaunched: true };
  }
  if (step === "portable") return installCliBundle(archivePath, options);
  if (step === "deb") return installDeb(archivePath, { home: options.home });
  if (step === "dmg" && kind !== "cli") return installMacApp(kind, archivePath, options);
  throw unsupportedInstall(platform, archivePath);
}

/** Tool available on `PATH`? Used to pick dpkg's privilege helper. */
function hasCommand(name: string): boolean {
  return run("sh", ["-c", `command -v ${name} >/dev/null 2>&1`]).ok;
}

/** One way to get root for dpkg, in the order the ladder tries it. */
export interface DebInstallAttempt {
  /** How this rung asks, quoted back when every rung failed. */
  label: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** sudo asks for the password on this process's own terminal. */
  interactive?: boolean;
}

export interface DebInstallEnvironment {
  /** The downloaded `.deb` to install. */
  deb: string;
  isRoot: boolean;
  has: (command: string) => boolean;
  /** stdin and stdout are a terminal, so sudo can prompt in place. */
  hasTty: boolean;
  /** A desktop session exists, so a window can ask for the password. */
  hasDisplay: boolean;
  /** Path of the `sudo -A` prompt written by askpassScript(). */
  askpass?: string;
}

/**
 * The program `sudo -A` runs to collect a password.
 *
 * A GUI process has no terminal to type into, so the window-shaped rung of the
 * ladder asks through whichever password dialog the desktop already ships.
 * Printing the password on stdout is exactly the contract `sudo -A` expects —
 * `zenity --password` is such a program — and `exit 1` turns "取消" into a clean
 * failure instead of a hang.
 */
export function askpassScript(debPath: string): string {
  const quoted = `'${`安装 luban 升级包需要管理员密码（${basename(debPath)}）`.replace(/'/gu, `'\\''`)}'`;
  return [
    "#!/bin/sh",
    `title=${quoted}`,
    'if command -v zenity >/dev/null 2>&1; then exec zenity --password --title="$title"; fi',
    'if command -v kdialog >/dev/null 2>&1; then exec kdialog --password "$title"; fi',
    'if command -v yad >/dev/null 2>&1; then exec yad --entry --hide-text --title "$title"; fi',
    'for helper in ssh-askpass x11-ssh-askpass lxqt-openssh-askpass gnome-ssh-askpass; do',
    '  found=$(command -v "$helper" 2>/dev/null) || continue',
    '  exec "$found" "$title"',
    'done',
    "exit 1",
    "",
  ].join("\n");
}

/**
 * Every way this machine can hand a `.deb` to root, best first.
 *
 * The old version picked exactly one: `pkexec` when installed, otherwise
 * `sudo -n`. `-n` means "fail rather than ask", so a machine without polkit (or
 * without a running polkit agent) could only upgrade when a sudo password
 * happened to be cached — the upgrade died with nothing the user could type.
 * A real prompt is now always on the list: this terminal when we have one, the
 * desktop's own dialog when we do not.
 */
export function debInstallAttempts(env: DebInstallEnvironment): DebInstallAttempt[] {
  const install = ["dpkg", "-i", env.deb];
  if (env.isRoot) return [{ label: "dpkg（已是 root）", command: "dpkg", args: ["-i", env.deb] }];
  const sudo = env.has("sudo");
  const attempts: DebInstallAttempt[] = [];
  // A password typed a minute ago: no dialog, no question, done.
  if (sudo) attempts.push({ label: "sudo：已缓存的授权", command: "sudo", args: ["-n", ...install] });
  if (env.hasTty) {
    // The person is looking at a terminal, so that is where the password goes.
    // A dialog on top of it would only ask the same question twice.
    if (sudo) attempts.push({ label: "sudo：在终端输入密码", command: "sudo", args: ["-p", "luban 需要管理员密码：", ...install], interactive: true });
    return attempts;
  }
  // No terminal of our own: ask through the session's password dialogs.
  if (env.has("pkexec")) attempts.push({ label: "系统授权对话框（polkit）", command: "pkexec", args: install });
  if (sudo && env.hasDisplay && env.askpass) {
    attempts.push({ label: "管理员密码窗口", command: "sudo", args: ["-A", ...install], env: { SUDO_ASKPASS: env.askpass } });
  }
  return attempts;
}

/** Write the `sudo -A` helper into the update folder and return its path. */
async function writeAskpass(home: string, debPath: string): Promise<string> {
  const directory = join(home, "updates");
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const path = join(directory, "askpass.sh");
  await writeFile(path, askpassScript(debPath), { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

/** Run one rung, keeping the output for the message if it is the last one. */
function runPrivileged(attempt: DebInstallAttempt): Promise<{ ok: boolean; output: string }> {
  return new Promise(resolveRun => {
    const stdio: StdioOptions = attempt.interactive ? "inherit" : ["ignore", "pipe", "pipe"];
    const child = spawn(attempt.command, attempt.args, {
      stdio,
      env: attempt.env ? { ...process.env, ...attempt.env } : process.env,
    });
    let output = "";
    const collect = (chunk: Buffer) => { if (output.length < 20_000) output += chunk.toString(); };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    // dpkg on a big package is slow, but never ten minutes slow.
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } }, 10 * 60_000);
    timer.unref?.();
    child.on("error", error => { clearTimeout(timer); resolveRun({ ok: false, output: `${output}${error.message}`.trim() }); });
    child.on("close", code => { clearTimeout(timer); resolveRun({ ok: code === 0, output: output.trim() }); });
  });
}

/** dpkg got far enough to complain about the package itself, not about rights. */
function dpkgReportedFailure(output: string): boolean {
  return /dpkg(-deb)?\s*[：:]\s*(error|错误|warning|警告)/iu.test(output)
    || /errors were encountered while processing|dependency problems|依赖关系问题/u.test(output);
}

export interface DebInstallOptions {
  /** luban home (holds the `sudo -A` helper); defaults to `$LUBAN_HOME` or `~/.luban`. */
  home?: string;
  /** Defaults to "stdin and stdout are a terminal". */
  tty?: boolean;
  /** Defaults to a session having DISPLAY or WAYLAND_DISPLAY. */
  display?: boolean;
}

/**
 * Install a Debian package.
 *
 * Replacing an installed `.deb` needs root, and the request is to be answered
 * with a password prompt rather than an error: every rung of
 * `debInstallAttempts` is a way to ask the user, and only when none of them can
 * ask does the package stay on disk with the one command that finishes the job.
 */
export async function installDeb(debPath: string, options: DebInstallOptions = {}): Promise<InstallResult> {
  if (process.platform !== "linux") {
    throw unsupportedInstall(process.platform, debPath);
  }
  if (!debPath.toLowerCase().endsWith(".deb")) throw unsupportedInstall("linux", debPath);
  if (!hasCommand("dpkg")) {
    throw new UpdateError("系统里没有 dpkg，无法安装升级包", `请手动安装 ${debPath}`);
  }
  const isRoot = process.getuid?.() === 0;
  const hasDisplay = options.display ?? Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  const home = options.home ?? resolve(process.env.LUBAN_HOME || join(homedir(), ".luban"));
  const environment: DebInstallEnvironment = {
    deb: debPath,
    isRoot,
    has: hasCommand,
    hasTty: options.tty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    hasDisplay,
  };
  if (hasDisplay && !isRoot && hasCommand("sudo")) {
    try {
      environment.askpass = await writeAskpass(home, debPath);
    } catch {
      // An unwritable home only removes one rung; the others still ask.
    }
  }
  const attempts = debInstallAttempts(environment);
  if (!attempts.length) {
    throw new UpdateError(
      "安装升级包需要管理员权限，但这台机器上没有能提示输入密码的方式",
      `安装包已下载到 ${debPath}，请在终端运行：sudo dpkg -i ${debPath}`,
    );
  }
  const tried: string[] = [];
  for (const attempt of attempts) {
    if (attempt.interactive) process.stdout.write(`\n需要管理员权限，请输入密码完成升级（${basename(debPath)}）。\n`);
    const result = await runPrivileged(attempt);
    if (result.ok) {
      // The package manager replaced the files under us; the user reopens luban.
      return { ok: true, target: debPath, restart: "manual" };
    }
    const tail = result.output.split("\n").filter(Boolean).slice(-2).join(" ");
    tried.push(`${attempt.label}${tail ? `：${tail}` : ""}`);
    // Rights were obtained and dpkg refused the package itself: another
    // password dialog would only repeat the same question.
    if (dpkgReportedFailure(result.output)) break;
  }
  const last = tried[tried.length - 1] ?? "";
  if (dpkgReportedFailure(last)) {
    throw new UpdateError(`安装 .deb 失败：${last}`, `请手动运行：sudo dpkg -i ${debPath}`);
  }
  throw new UpdateError(
    "没能完成管理员授权，升级没有执行",
    `安装包已下载到 ${debPath}；请在终端运行 sudo dpkg -i ${debPath}（会提示输入密码）\n已尝试：${tried.join("；")}`,
  );
}


async function installCliBundle(archivePath: string, options: { waitForPid?: number; home?: string; root?: string }): Promise<InstallResult> {
  const root = options.root ?? cliInstallRoot();
  if (!root) {
    throw new UpdateError("这个 luban 是从源码目录运行的，没法自动替换", `请手动解压 ${archivePath}，或重新构建`);
  }
  if (!existsSync("/usr/bin/unzip") && !run("unzip", ["-v"]).ok) {
    throw new UpdateError("系统里没有 unzip，无法解压升级包", `请手动解压 ${archivePath}`);
  }
  const staging = `${root}.next-${Date.now()}`;
  rmSync(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true, mode: 0o755 });
  const unzipped = run("unzip", ["-q", archivePath, "-d", staging]);
  if (!unzipped.ok) {
    rmSync(staging, { recursive: true, force: true });
    throw new UpdateError(`解压失败：${unzipped.output || "unzip 报错"}`);
  }
  // The archive contains one top-level folder named after the build.
  const entries = readdirSync(staging).filter((name) => !name.startsWith("__"));
  const payload = entries.length === 1 ? join(staging, entries[0]!) : staging;
  if (!existsSync(join(payload, "luban")) && !existsSync(join(payload, "luban.cmd"))) {
    rmSync(staging, { recursive: true, force: true });
    throw new UpdateError("升级包里没有 luban 启动脚本，已放弃安装");
  }
  await deferredReplace([{ from: payload, to: root }], { waitForPid: options.waitForPid, home: options.home });
  return { ok: true, target: root, restart: "manual" };
}

async function installMacApp(kind: AppKind, dmgPath: string, options: { waitForPid?: number; home?: string }): Promise<InstallResult> {
  if (process.platform !== "darwin") {
    throw new UpdateError("桌面版安装包是 macOS 的 dmg，当前系统无法自动安装", `安装包已下载到 ${dmgPath}`);
  }
  const bundle = BUNDLE_NAME[kind];
  const running = appBundlePath();
  const target = running && basename(running) === bundle ? running : join("/Applications", bundle);
  const mount = join(dirname(dmgPath), `mount-${Date.now()}`);
  await mkdir(mount, { recursive: true, mode: 0o755 });
  const attached = run("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, dmgPath]);
  if (!attached.ok) {
    rmSync(mount, { recursive: true, force: true });
    throw new UpdateError(`挂载 dmg 失败：${attached.output || "hdiutil 报错"}`);
  }
  const staging = `${target}.new-${Date.now()}`;
  try {
    const source = join(mount, bundle);
    if (!existsSync(source)) throw new UpdateError(`dmg 里没有 ${bundle}`);
    rmSync(staging, { recursive: true, force: true });
    const copied = run("ditto", [source, staging]);
    if (!copied.ok) throw new UpdateError(`复制应用失败：${copied.output || "ditto 报错"}`);
    run("xattr", ["-dr", "com.apple.quarantine", staging]);
  } finally {
    run("hdiutil", ["detach", mount, "-quiet"]);
    rmSync(mount, { recursive: true, force: true });
  }
  await deferredReplace([{ from: staging, to: target }], { waitForPid: options.waitForPid, home: options.home, reopen: target });
  return { ok: true, target, restart: "relaunch" };
}
