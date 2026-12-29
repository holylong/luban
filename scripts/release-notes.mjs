/**
 * Compose the GitHub Release body for one version.
 *
 * The workflow used to hard-code the install table into every packaging job and
 * then rewrite the body once more at the end, so the published notes were an
 * install manual with no mention of what changed — the opposite of what a user
 * on the release page needs. This script is the single source of that body:
 * this version's CHANGELOG section first, then the packages it produced.
 *
 *   node scripts/release-notes.mjs --version 2.9.6 [--platform all|linux|windows|macos] [--out notes.md]
 *
 * A version without a CHANGELOG section is an error, matching `publish:release`:
 * a release nobody can describe is not worth announcing.
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { changelogNotes } from "./publish-release.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** @typedef {"linux" | "windows" | "macos" | "android"} PackagePlatform */
/** @typedef {"all" | "all-with-android" | PackagePlatform} Platform */

/**
 * Install instructions for one platform, written for the release page reader
 * rather than for the build machine.
 * @param {PackagePlatform} platform @param {string} version
 */
function platformSection(platform, version) {
  if (platform === "linux") {
    return [
      "**Linux**（`.deb`，安装后直接运行）",
      "",
      `- \`luban-cli_${version}_amd64.deb\`：终端版，安装后运行 \`luban\` 或 \`luban-cli\`。`,
      `- \`luban-desktop_${version}_amd64.deb\`：桌面工作台，安装后运行 \`luban-desktop\`。`,
      `- \`luban-desktop-dsh_${version}_amd64.deb\`：Desktop DSH 对话版，安装后运行 \`luban-desktop-dsh\`，可与工作台同时运行。`,
      `- \`luban-creator_${version}_amd64.deb\`：造物主，安装后从应用菜单打开 luban Creator，或运行 \`luban-creator\`。`,
      `- 安装 \`luban-soul_${version}_amd64.deb\` 后，从应用菜单打开 luban Soul 或运行 \`luban-soul\` 进入灵魂模式。`,
      "",
      "配置目录：`~/.luban/config.json`。",
    ].join("\n");
  }
  if (platform === "windows") {
    return [
      "**Windows x64**（五个安装器 + 便携 ZIP，已内置 Node.js）",
      "",
      `- \`luban-desktop-${version}-win-x64-setup.exe\`：桌面工作台安装包；双击安装，新版本运行安装器即可覆盖升级，无需反复解压。支持快捷方式和系统卸载，保留用户配置与会话。`,
      `- \`luban-desktop-dsh-${version}-win-x64-setup.exe\`：对话版安装包，安装后从开始菜单打开 luban Desktop DSH。`,
      `- \`luban-cli-${version}-win-x64-setup.exe\`：终端版安装包；装好后 \`luban\` 直接可用（把目录写入用户 PATH，卸载时移除），并带开始菜单快捷方式。`,
      `- \`luban-creator-${version}-win-x64-setup.exe\`：造物主安装包；装好后从开始菜单打开 luban Creator。`,
      `- 运行 \`luban-soul-${version}-win-x64-setup.exe\` 后，从开始菜单打开 luban Soul 进入灵魂模式。`,
      "",
      "五个安装器各有独立目录和卸载项，可以同时装在一台机器上，互不覆盖。",
      "",
      `- \`luban-cli-${version}-win-x64.zip\`：终端版，解压后运行 \`luban.cmd\`。`,
      `- \`luban-desktop-${version}-win-x64.zip\`：图形桌面版，解压后运行 \`luban-desktop.cmd\`（含 \`luban.cmd\`）。`,
      `- \`luban-desktop-dsh-${version}-win-x64.zip\`：解压后运行 \`luban-desktop-dsh.cmd\` 进入对话页。`,
      `- \`luban-creator-${version}-win-x64.zip\`：造物主，解压后运行 \`luban-creator.cmd\`。`,
      `- 解压 \`luban-soul-${version}-win-x64.zip\` 后运行 \`luban-soul.cmd\` 进入灵魂模式。`,
      "",
      "配置目录：`%USERPROFILE%\\.luban\\config.json`。",
    ].join("\n");
  }
  if (platform === "android") {
    return [
      "**Android**（Android 8.0 及以上，两款可同时安装）",
      "",
      `- \`luban-android-web-${version}.apk\`：WebView 版，打开服务端的手机控制台。`,
      `- \`luban-android-native-${version}.apk\`：原生版，直接连接中继。`,
    ].join("\n");
  }
  return [
    "**macOS**（无需安装，已内置 Node.js；x64 与 arm64 各一份）",
    "",
    `- 解压 \`luban-cli-${version}-mac-x64.zip\` / \`luban-cli-${version}-mac-arm64.zip\` 后，运行 \`./luban\` 或双击 \`luban.command\`。`,
    `- 打开 \`luban-desktop-${version}-mac-x64.dmg\` / \`luban-desktop-${version}-mac-arm64.dmg\`，把卷内 \`luban.app\` 拖入「应用程序」。`,
    `- 打开 \`luban-desktop-dsh-${version}-mac-x64.dmg\` / \`luban-desktop-dsh-${version}-mac-arm64.dmg\`，把对话版 \`luban Desktop DSH.app\` 拖入「应用程序」。`,
    `- \`luban-creator-${version}-mac-x64.dmg\` / \`luban-creator-${version}-mac-arm64.dmg\`：把卷内 \`Creator.app\` 拖入「应用程序」。`,
    `- 打开 \`luban-soul-${version}-mac-x64.dmg\` / \`luban-soul-${version}-mac-arm64.dmg\`，把卷内 \`Soul.app\` 拖入「应用程序」即可使用灵魂模式。`,
    "  图形应用无法生成镜像时，改为发布同名 `.zip`。",
    "",
    "macOS 包为 ad-hoc 签名，首次打开若被 Gatekeeper 拦截，执行 `xattr -dr com.apple.quarantine .`。",
    "",
    "配置目录：`~/.luban/config.json`。",
  ].join("\n");
}

/** @param {string} platform @returns {PackagePlatform} */
function checkPlatform(platform) {
  if (platform === "linux" || platform === "windows" || platform === "macos" || platform === "android") return platform;
  throw new Error(`unknown platform ${platform}: expected all, all-with-android, linux, windows, macos or android`);
}

/**
 * Build the release body: what changed, then how to install it.
 * @param {{ version: string, changelog: string, platform?: Platform }} options
 */
export function releaseBody({ version, changelog, platform = "all" }) {
  const changes = changelogNotes(version, changelog);
  if (!changes) {
    throw new Error(`CHANGELOG.md has no "## ${version} — <date>" section: write it before publishing, or pass --notes-file yourself`);
  }
  /** @type {PackagePlatform[]} */
  const wanted = platform === "all" || platform === "all-with-android"
    ? ["linux", "windows", "macos"] : [checkPlatform(platform)];
  if (platform === "all-with-android") wanted.push("android");
  const sections = wanted.map(item => platformSection(item, version));
  return [
    "## 更新内容",
    "",
    changes,
    "",
    "## 安装包",
    "",
    sections.join("\n\n"),
    "",
  ].join("\n");
}

/**
 * Repair an already-published body: keep whatever install text is in it and put
 * 更新内容 in front. Old bodies name the files that were really uploaded, so they
 * are never regenerated from this version's naming scheme.
 *
 * Returns "" when the body already carries 更新内容, which makes the repair
 * idempotent and safe to re-run from a workflow.
 *
 * @param {{ version: string, changelog: string, base: string }} options
 */
export function mergeWithBase({ version, changelog, base }) {
  const text = String(base ?? "").replace(/\r\n/gu, "\n");
  if (/^##\s*更新内容\s*$/mu.test(text)) return "";
  const changes = changelogNotes(version, changelog);
  if (!changes) throw new Error(`CHANGELOG.md has no "## ${version} — <date>" section: cannot describe this release`);
  const rest = text.replace(/^\s+|\s+$/gu, "");
  if (!rest) return releaseBody({ version, changelog });
  return `## 更新内容\n\n${changes}\n\n---\n\n${rest}\n`;
}

/**
 * Parse `--flag value` pairs; an unknown flag is an error rather than silently ignored.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  /** @type {{ version?: string, platform: string, changelog: string, out?: string, base?: string, help?: boolean }} */
  const options = { platform: "all", changelog: join(root, "CHANGELOG.md") };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") return { ...options, help: true };
    if (arg !== "--version" && arg !== "--platform" && arg !== "--changelog" && arg !== "--out" && arg !== "--base") {
      throw new Error(`unknown option ${arg}`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
    index += 1;
    if (arg === "--version") options.version = value;
    else if (arg === "--platform") options.platform = value;
    else if (arg === "--changelog") options.changelog = value;
    else if (arg === "--base") options.base = value;
    else options.out = value;
  }
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(String(options.version ?? ""))) {
    throw new Error("--version must look like MAJOR.MINOR.PATCH");
  }
  /** @type {Platform} */
  const platform = options.platform === "all" || options.platform === "all-with-android"
    ? options.platform : checkPlatform(options.platform);
  return { ...options, platform };
}

const help = `Usage: node scripts/release-notes.mjs --version X.Y.Z [options]

  --version    the version whose CHANGELOG section becomes 更新内容
  --platform   all (default), all-with-android, linux, windows, macos or android
  --changelog  CHANGELOG.md to read (default: this repository's)
  --out        write the body to a file instead of stdout
  --base       repair an existing body: keep it verbatim, prepend 更新内容
`;

/**
 * @param {string[]} argv
 * @param {{ changelog?: string, read?: (path: string) => Promise<string>, write?: (path: string, text: string) => Promise<void>, stdout?: (text: string) => void }} [deps]
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const options = parseArgs(argv);
  if (options.help) {
    (deps.stdout ?? (text => process.stdout.write(text)))(help);
    return 0;
  }
  const changelog = deps.changelog ?? await readFile(options.changelog, "utf8");
  const version = String(options.version);
  const say = deps.stdout ?? (text => process.stdout.write(text));
  let body = releaseBody({ version, changelog, platform: options.platform });
  if (options.base) {
    const existing = await (deps.read ?? (path => readFile(path, "utf8")))(options.base);
    body = mergeWithBase({ version, changelog, base: existing });
    if (!body) {
      say(`notes unchanged: ${version} already leads with 更新内容\n`);
      return 0;
    }
  }
  if (options.out) {
    await (deps.write ?? ((path, text) => writeFile(path, text, "utf8")))(options.out, body);
    say(`notes written: ${options.out} (${body.length} chars)\n`);
  } else {
    say(body);
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().then(code => process.exit(code)).catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
