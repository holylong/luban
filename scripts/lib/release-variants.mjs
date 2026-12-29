import { copyFileSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { copyCreatorVoice } from "./creator-voice.mjs";

export const variants = ["cli", "desktop", "creator", "soul"];

export function selectedVariants(selection) {
  if (selection === "all") return variants;
  if (!variants.includes(selection)) throw new Error(`choose all or one of ${variants.join(", ")}`);
  return [selection];
}

export function usesCreator(kind) {
  return kind === "creator" || kind === "soul";
}

// Soul runs the same application and voice worker as Creator. Give its copy
// its own Electron identity so a running Creator won't swallow a Soul launch.
export function stageElectronApp(root, target, kind, version) {
  if (usesCreator(kind) && !existsSync(join(root, "dist", "web-ui", "creator.html"))) {
    throw new Error("Creator web UI missing; install the dev dependencies and rebuild");
  }
  cpSync(join(root, "apps", usesCreator(kind) ? "creator" : kind), target, { recursive: true });
  if (usesCreator(kind)) copyCreatorVoice(root, target);
  const entry = join(target, "package.json");
  const manifest = JSON.parse(readFileSync(entry, "utf8"));
  // Electron derives the profile and single-instance lock from this name. Only
  // the checkout uses -dev; upgrades must keep the existing installed profile.
  if (kind === "desktop") manifest.name = "luban-desktop";
  if (kind === "soul") {
    manifest.name = "luban-soul";
    manifest.productName = "Soul";
    manifest.desktopName = "luban-soul.desktop";
    for (const name of ["tray.png", "tray@2x.png"]) {
      copyFileSync(join(root, "assets", `soul-${name}`), join(target, "assets", name));
    }
  }
  // Without a version app.getVersion() reports Electron's version or "0.0".
  writeFileSync(entry, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
}
