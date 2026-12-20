/** Build self-contained Linux CLI, Desktop and Creator installers. */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { patchInk } from "./patch-ink.mjs";
import { copyCreatorVoice } from "./lib/creator-voice.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const architecture = { x64: "amd64", arm64: "arm64" }[process.arch];

function run(label, command, args, cwd) {
  process.stdout.write(`\n> ${label}\n`);
  const result = spawnSync(command, args, { cwd, stdio: "inherit", shell: false });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} failed (${result.status})`);
}

const nodeLicense = [resolve(dirname(process.execPath), "..", "LICENSE"), "/usr/share/doc/nodejs/copyright"]
  .find(candidate => existsSync(candidate));

/**
 * Put the artwork where a Linux launcher looks for it.
 *
 * A launcher draws the PNG as it is, with no mask of its own, so the square
 * `assets/luban-<size>.png` set read as an unrounded dark tile on the desktop.
 * `assets/linux/` is the rounded artwork cut from `assets/luban-app-1024.png` —
 * the same icon macOS ships and the same treatment Creator's pixmap gets. The
 * square files stay for the tray, the window icon and the Web UI, where a
 * full-bleed tile is right.
 *
 * @param {string} stage Debian staging root.
 * @param {"cli" | "desktop" | "creator"} kind
 */
export function installIcons(stage, kind) {
  const pixmaps = join(stage, "usr", "share", "pixmaps");
  mkdirSync(pixmaps, { recursive: true });
  if (kind === "creator") {
    copyFileSync(join(root, "assets", "creator-app-1024.png"), join(pixmaps, "luban-creator.png"));
    return;
  }
  const icons = join(stage, "usr", "share", "icons");
  copyFileSync(join(root, "assets", "linux", "luban-1024.png"), join(pixmaps, "luban.png"));
  for (const size of [16, 24, 32, 48, 64, 128, 192, 256, 512]) {
    const directory = join(icons, "hicolor", `${size}x${size}`, "apps");
    mkdirSync(directory, { recursive: true });
    copyFileSync(join(root, "assets", "linux", `luban-${size}.png`), join(directory, "luban.png"));
  }
}

/** @param {"cli" | "desktop" | "creator"} kind */
function packageVariant(kind) {
  if (kind === "creator" && !existsSync(join(root, "dist", "web-ui", "creator.html"))) {
    throw new Error("Creator web UI missing; install the dev dependencies and rebuild");
  }
  const packageName = `luban-${kind}`;
  const stage = mkdtempSync(join(tmpdir(), `${packageName}-deb-`));
  const payload = join(stage, "opt", packageName);
  const app = join(payload, "app");
  const bin = join(stage, "usr", "bin");
  try {
    mkdirSync(app, { recursive: true });
    mkdirSync(bin, { recursive: true });
    cpSync(join(root, "dist"), join(app, "dist"), { recursive: true });
    if (existsSync(join(root, "plugins"))) cpSync(join(root, "plugins"), join(app, "plugins"), { recursive: true });
    mkdirSync(join(app, "scripts", "lib"), { recursive: true });
    copyFileSync(join(root, "scripts", "patch-ink.mjs"), join(app, "scripts", "patch-ink.mjs"));
    copyFileSync(join(root, "scripts", "lib", "ink-text-cache.mjs"), join(app, "scripts", "lib", "ink-text-cache.mjs"));
    for (const name of ["package.json", "package-lock.json", "README.md"]) copyFileSync(join(root, name), join(app, name));
    run(`Install ${kind} runtime dependencies`, "npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], app);
    patchInk(app);
    copyFileSync(process.execPath, join(payload, "node"));
    chmodSync(join(payload, "node"), 0o755);
    copyFileSync(nodeLicense, join(payload, "NODE-LICENSE"));
    run(`Smoke test ${kind} runtime`, join(payload, "node"), [join(app, "dist", "cli.js"), "--version"], app);

    if (kind === "cli") {
      for (const name of ["luban", "luban-cli"]) {
        const target = join(bin, name);
        copyFileSync(join(root, "packaging", "linux", "luban"), target);
        chmodSync(target, 0o755);
      }
    } else {
      const electronSource = join(root, "node_modules", "electron", "dist");
      if (!existsSync(join(electronSource, "electron"))) throw new Error(`Electron runtime missing; run npm run release -- --kind ${kind}`);
      const electron = join(payload, "electron");
      const sandboxSource = join(electronSource, "chrome-sandbox");
      const sandboxTarget = join(electron, "chrome-sandbox");
      cpSync(electronSource, electron, { recursive: true, filter: source => source !== sandboxSource });
      // The development runtime can link to a system-installed helper.
      // Ship a separate executable so chmod only touches the package staging area.
      copyFileSync(sandboxSource, sandboxTarget);
      chmodSync(sandboxTarget, 0o4755);
      cpSync(join(root, "apps", kind), join(payload, kind), { recursive: true });
      if (kind === "creator") copyCreatorVoice(root, join(payload, kind));
      // Electron reads the version from its own package.json; without it
      // `app.getVersion()` answers the Electron runtime version ("0.0") and the
      // menu's update check compares luban against a number that is not luban's.
      const entry = join(payload, kind, "package.json");
      writeFileSync(entry, `${JSON.stringify({ ...JSON.parse(readFileSync(entry, "utf8")), version }, null, 2)}\n`);
      for (const name of kind === "desktop" ? ["luband", packageName] : [packageName]) {
        const launcher = join(bin, name);
        copyFileSync(join(root, "packaging", "linux", packageName), launcher);
        chmodSync(launcher, 0o755);
      }
      const applications = join(stage, "usr", "share", "applications");
      mkdirSync(applications, { recursive: true });
      const desktopFile = kind === "creator" ? "luban-creator.desktop" : "luban.desktop";
      copyFileSync(join(root, "packaging", "linux", desktopFile), join(applications, `${packageName}.desktop`));
      installIcons(stage, kind);
    }

    const metadata = join(stage, "DEBIAN");
    mkdirSync(metadata);
    const desktopDependencies = ", libnss3, libatk1.0-0, libatk-bridge2.0-0, libgtk-3-0 | libgtk-3-0t64, libasound2 | libasound2t64, libgbm1";
    writeFileSync(join(metadata, "control"), [
      `Package: ${packageName}`, `Version: ${version}`, `Architecture: ${architecture}`,
      "Maintainer: luban <noreply@github.com>", "Section: devel", "Priority: optional",
      ...(kind === "creator" ? [] : ["Conflicts: luban", "Replaces: luban"]),
      `Depends: libc6 (>= 2.28), libstdc++6${kind === "cli" ? "" : desktopDependencies}`,
      `Description: luban ${{ cli: "command-line coding agent", desktop: "graphical coding workspace", creator: "Creator task queue" }[kind]}`,
      { cli: " Run the luban Agent in a terminal or script.", desktop: " Browse project files and code in a desktop window.", creator: " Schedule and manage tasks in the Creator desktop app." }[kind], "",
    ].join("\n"));
    const output = join(root, "release");
    mkdirSync(output, { recursive: true });
    const deb = join(output, `${packageName}_${version}_${architecture}.deb`);
    run(`Package ${kind} installer`, "dpkg-deb", ["--build", "--root-owner-group", stage, deb], root);
    process.stdout.write(`\nInstaller: ${deb}\n`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function main() {
  if (process.platform !== "linux" || !architecture) throw new Error("package:linux requires Linux x64 or arm64");
  const selection = process.argv[2] || "all";
  if (!["all", "cli", "desktop", "creator"].includes(selection)) throw new Error("choose all, cli, desktop, or creator");
  if (!nodeLicense) throw new Error("Node.js license not found beside node or in /usr/share/doc/nodejs");
  run("Build luban", process.execPath, [join(root, "scripts", "build.mjs")], root);
  if (selection === "all" || selection === "cli") packageVariant("cli");
  if (selection === "all" || selection === "desktop") packageVariant("desktop");
  if (selection === "all" || selection === "creator") packageVariant("creator");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
