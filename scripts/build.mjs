/**
 * Cross-platform build for luban.
 *
 * Two independent products are produced:
 *   1. the Node runtime (tsc -> dist/)                 — always required
 *   2. the browser workbench (tsc check + vite -> dist/web-ui/) — needs the
 *      frontend toolchain
 *
 * The web step is allowed to be skipped with a loud warning when `vite` is not
 * installed, because the server embeds a fallback console and `npm run build`
 * must not fail in an environment where the optional toolchain is missing.
 * A failing server build, or a failing web build with the toolchain present,
 * is always a hard error.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { patchInk } from "./patch-ink.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");

function run(label, command, args) {
  process.stdout.write(`\n> ${label}\n`);
  // Invoke Node directly so paths containing spaces remain intact on Windows.
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", shell: false });
  if (result.error) throw new Error(`${label} could not start: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${label} failed with exit code ${result.status}`);
}

function have(specifier) {
  try { require.resolve(specifier); return true; }
  catch { return false; }
}

// The TUI samples four pixels per axis per cell. Downsample once at build
// time instead of decoding 1.6M pixels before every first frame. Weight colors
// by alpha to avoid darkening the translucent outline.
function terminalMascot(source) {
  const { PNG } = require("pngjs");
  const image = PNG.sync.read(readFileSync(source));
  const scale = Math.max(1, Math.ceil(Math.max(image.width, image.height) / 384));
  const out = new PNG({ width: Math.ceil(image.width / scale), height: Math.ceil(image.height / scale) });
  for (let y = 0; y < out.height; y++) for (let x = 0; x < out.width; x++) {
    let r = 0, g = 0, b = 0, alpha = 0, count = 0;
    for (let sy = y * scale; sy < Math.min((y + 1) * scale, image.height); sy++) {
      for (let sx = x * scale; sx < Math.min((x + 1) * scale, image.width); sx++) {
        const i = (sy * image.width + sx) * 4;
        const a = image.data[i + 3];
        r += image.data[i] * a; g += image.data[i + 1] * a; b += image.data[i + 2] * a;
        alpha += a; count++;
      }
    }
    const i = (y * out.width + x) * 4;
    out.data[i] = Math.round(r / (alpha || 1));
    out.data[i + 1] = Math.round(g / (alpha || 1));
    out.data[i + 2] = Math.round(b / (alpha || 1));
    out.data[i + 3] = Math.round(alpha / count);
  }
  return PNG.sync.write(out);
}

// Start from a clean tree so stale output from a previous layout can never be
// served. rmSync with force is a no-op when the directory is absent.
rmSync(join(root, "dist"), { recursive: true, force: true });

if (!existsSync(tsc)) {
  process.stderr.write(
    "TypeScript is not installed.\n" +
    "Run `npm install` in this directory first, then retry the build.\n",
  );
  process.exit(1);
}

try {
  patchInk(root);
  run("server (tsc)", process.execPath, [tsc, "-p", "tsconfig.json"]);
  if (process.platform === "win32") {
    // Ship a ready-to-run helper. Never compile native code in a user's workspace.
    const compiler = ["Framework64", "Framework"]
      .map(folder => join(process.env.SystemRoot || "C:\\Windows", "Microsoft.NET", folder, "v4.0.30319", "csc.exe"))
      .find(file => existsSync(file));
    if (compiler) {
      run("Creator (Windows computer control)", compiler, [
        "/nologo", "/optimize+", "/codepage:65001", "/reference:System.Web.Extensions.dll",
        "/reference:System.Drawing.dll", "/reference:System.Windows.Forms.dll",
        "/out:" + join(root, "dist", "creator-computer.exe"), join(root, "apps", "creator", "native", "computer.cs"),
      ]);
    } else {
      process.stderr.write("Windows .NET Framework compiler missing. Creator computer control will be unavailable.\n");
    }
  }
  mkdirSync(join(root, "dist", "assets"), { recursive: true });
  writeFileSync(join(root, "dist", "assets", "luban-mascot.png"), terminalMascot(join(root, "assets", "luban-mascot.png")));
  cpSync(join(root, "assets", "skins"), join(root, "dist", "assets", "skins"), { recursive: true });
} catch (error) {
  process.stderr.write(`\n${error.message}\n`);
  process.exit(1);
}

// The build starts from a clean dist, so the executable bit that `npm link`
// relies on for the global `luban` shim has to be restored here. Leaving
// it to scripts/build_lnk.sh means a later plain `npm run build` silently breaks the
// linked command with "permission denied".
if (process.platform !== "win32") {
  try {
    chmodSync(join(root, "dist", "cli.js"), 0o755);
  } catch (error) {
    process.stderr.write(`warning: could not mark dist/cli.js executable: ${error.message}\n`);
  }
}

const viteBin = join(root, "node_modules", "vite", "bin", "vite.js");
const webToolchain = existsSync(viteBin) && have("react-dom") && have("react");

if (!webToolchain) {
  process.stderr.write(
    "\n[web] skipping the browser workbench build: the frontend toolchain is missing.\n" +
    "      missing: " +
    [!existsSync(viteBin) && "vite", !have("react-dom") && "react-dom", !have("react") && "react"].filter(Boolean).join(", ") +
    "\n      Run `npm install` to install it. Until then the server still runs and serves the\n" +
    "      built-in fallback console at http://127.0.0.1:<port>/ .\n\n",
  );
  process.exit(0);
}

try {
  run("web types (tsc)", process.execPath, [tsc, "-p", "tsconfig.client.json"]);
  run("web bundle (vite)", process.execPath, [viteBin, "build"]);
} catch (error) {
  process.stderr.write(`\n${error.message}\n`);
  process.exit(1);
}

process.stdout.write("\nbuild ok: dist/ (server) + dist/web-ui/ (browser workbench)\n");
