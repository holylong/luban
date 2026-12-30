import { copyFileSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { copyCreatorVoice } from "./creator-voice.mjs";

export const variants = ["cli", "desktop", "desktop-dsh", "creator", "soul"];

export function selectedVariants(selection) {
  if (selection === "all") return variants;
  if (!variants.includes(selection)) throw new Error(`choose all or one of ${variants.join(", ")}`);
  return [selection];
}

export function usesCreator(kind) {
  return kind === "creator" || kind === "soul";
}

// Both desktop editions share one shell, as do Creator and Soul. Stage each
// with its own Electron identity so launches never go to the wrong edition.
export function stageElectronApp(root, target, kind, version) {
  if (usesCreator(kind) && !existsSync(join(root, "dist", "web-ui", "creator.html"))) {
    throw new Error("Creator web UI missing; install the dev dependencies and rebuild");
  }
  cpSync(join(root, "apps", usesCreator(kind) ? "creator" : "desktop"), target, { recursive: true });
  if (usesCreator(kind)) copyCreatorVoice(root, target);
  // The Electron shell is a sibling of the CLI, not inside its node_modules tree.
  if (process.platform === "win32" && (kind === "desktop" || kind === "desktop-dsh")) {
    cpSync(join(root, "node_modules", "iconv-lite"), join(target, "node_modules", "iconv-lite"), { recursive: true });
  }
  const entry = join(target, "package.json");
  const manifest = JSON.parse(readFileSync(entry, "utf8"));
  // Electron derives the profile and single-instance lock from this name. Only
  // the checkout uses -dev; upgrades must keep the existing installed profile.
  manifest.name = `luban-${kind}`;
  if (kind === "desktop-dsh") {
    manifest.desktopName = "luban-desktop-dsh.desktop";
    copyFileSync(join(root, "assets", "desktop-dsh-app-1024.png"), join(target, "icon.png"));
    copyFileSync(join(root, "assets", "desktop-dsh.ico"), join(target, "icon.ico"));
  }
  if (kind === "soul") {
    manifest.productName = "Soul";
    manifest.desktopName = "luban-soul.desktop";
    for (const name of ["tray.png", "tray@2x.png"]) {
      copyFileSync(join(root, "assets", `soul-${name}`), join(target, "assets", name));
    }
  }
  // Without a version app.getVersion() reports Electron's version or "0.0".
  writeFileSync(entry, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
}
