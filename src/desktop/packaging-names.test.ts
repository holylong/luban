import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { inflateSync } from "node:zlib";
import { join } from "node:path";

const root = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");

/**
 * Alpha of a PNG's top-left pixel.
 *
 * The Linux launcher draws the file as it is, so "rounded" is not a style but
 * this byte: a corner that is transparent. Only the first scanline is decoded,
 * where every PNG filter reduces to the raw bytes, so no image library is
 * needed to say whether the corner of the artwork has been cut away.
 */
function topLeftAlpha(path: string): number {
  const png = readFileSync(path);
  expect({ depth: png[24], colorType: png[25] }).toEqual({ depth: 8, colorType: 6 });
  const chunks: Buffer[] = [];
  for (let offset = 8; offset + 8 <= png.length;) {
    const length = png.readUInt32BE(offset);
    if (png.toString("ascii", offset + 4, offset + 8) === "IDAT") chunks.push(png.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  return raw[4];
}

describe("desktop packaging names", () => {
  it("installs the app as luban, without the Desktop suffix", () => {
    expect(read("scripts/package-macos.mjs")).toContain('const APP_NAME = "luban";');
    expect(read("apps/desktop/main.cjs")).toContain('const appTitle = dsh ? "luban Desktop DSH" : "luban";');
    expect(read("apps/desktop/main.cjs")).toContain('app.setName(appTitle);');
    expect(read("apps/desktop/main.cjs")).toContain("return `${appTitle}${");
    expect(read("packaging/linux/luban.desktop")).toContain("Name=luban\n");
    expect(read("scripts/package-windows.mjs")).toContain('ProductName: "luban"');
    expect(read("packaging/macos/luban-desktop")).toContain('"$root/luban.app/Contents/Resources"');
  });

  it("resolves the update modules from the bundled CLI, not the entry folder", () => {
    const main = read("apps/desktop/main.cjs");
    // A bundle keeps the CLI at Resources/luban/dist, which __dirname knows
    // nothing about: resolving ../../dist/core there threw MODULE_NOT_FOUND and
    // made the menu's 检查更新 die in every installed app.
    expect(main).toContain("const cliDist = dirname(cli);");
    expect(main).toContain('pathToFileURL(join(cliDist, "core")).href');
    expect(main).not.toContain('resolve(__dirname, "../../dist/core")');
  });

  it("installs a rounded icon on Linux, cut from the same artwork as macOS", () => {
    // A Linux launcher masks nothing: the square assets/luban-<size>.png files
    // put an unrounded dark tile on the desktop next to Creator's rounded one.
    for (const size of [16, 24, 32, 48, 64, 128, 192, 256, 512, 1024]) {
      const file = join(root, "assets", "linux", `luban-${size}.png`);
      expect(existsSync(file), `assets/linux/luban-${size}.png`).toBe(true);
      const png = readFileSync(file);
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
      expect(topLeftAlpha(file)).toBe(0);
    }
    // The square art stays for the tray, the window icon and the Web UI.
    expect(topLeftAlpha(join(root, "assets", "luban-512.png"))).toBe(255);
    expect(topLeftAlpha(join(root, "assets", "luban-app-1024.png"))).toBe(0);
    const packaging = read("scripts/package-linux.mjs");
    expect(packaging).toContain('join(root, "assets", "linux", `luban-${size}.png`)');
    expect(packaging).toContain('join(root, "assets", "linux", "luban-1024.png")');
  });

  it("installs the rounded set where a Linux launcher looks for it", async () => {
    const { installIcons } = await import("../../scripts/package-linux.mjs");
    const stage = mkdtempSync(join(tmpdir(), "luban-icons-"));
    try {
      const artwork = new Set<string>();
      for (const kind of ["desktop", "desktop-dsh", "cli", "creator", "soul"] as const) {
        const name = kind === "desktop" ? "luban" : `luban-${kind}`;
        installIcons(stage, kind);
        const entry = read(`packaging/linux/${name}.desktop`);
        expect(entry).toContain(`Icon=${name}\n`);
        expect(entry).toContain(`Terminal=${kind === "cli"}\n`);
        const icon = join(stage, "usr", "share", "pixmaps", `${name}.png`);
        expect(topLeftAlpha(icon)).toBe(0);
        artwork.add(readFileSync(icon).toString("base64"));
      }
      expect(artwork.size).toBe(5);
      // `Icon=luban` resolves through hicolor; pixmaps is the fallback theme.
      expect(topLeftAlpha(join(stage, "usr", "share", "icons", "hicolor", "256x256", "apps", "luban.png"))).toBe(0);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });

  it("ships a rounded macOS icon and keeps the square one for the tray", () => {
    expect(existsSync(join(root, "assets", "luban-app-1024.png"))).toBe(true);
    expect(existsSync(join(root, "assets", "luban-512.png"))).toBe(true);
    // The macOS iconset must come from the rounded asset, or Finder shows a square.
    // The name lives in the bundle spec; makeIcon() adds the extension.
    expect(read("scripts/package-macos.mjs")).toContain('icon: "luban-app-1024"');
    expect(read("scripts/package-macos.mjs")).toContain('icon: "creator-app-1024"');
    expect(read("scripts/package-macos.mjs")).toContain('icon: "soul-app-1024"');
    expect(read("scripts/package-macos.mjs")).toContain('"cli-app-1024.png"');
    expect(read("scripts/package-macos.mjs")).toContain("`${name}.png`");
  });

  it("starts Desktop DSH from its own bundle on each platform", () => {
    expect(read("packaging/windows/luban-desktop-dsh.cmd")).toContain('"%ROOT%desktop-dsh" %*');
    expect(read("packaging/linux/luban-desktop-dsh")).toContain('/opt/luban-desktop-dsh/desktop-dsh "$@"');
    expect(read("scripts/package-macos.mjs")).toContain('bundle: "luban Desktop DSH", identifier: "com.luban.desktop-dsh"');
    expect(read("packaging/macos/luban")).toContain("'luban Desktop DSH'");
  });

  it("starts Soul without a separately installed Creator on Windows and Linux", () => {
    expect(read("packaging/windows/luban-soul.cmd")).toContain('"%ROOT%soul" --soul %*');
    expect(read("packaging/linux/luban-soul")).toContain('/opt/luban-soul/soul --soul "$@"');
    expect(read("apps/creator/main.cjs")).toContain('soulApp || process.argv.includes("--soul")');
  });
});
