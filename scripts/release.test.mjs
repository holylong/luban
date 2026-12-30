import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { artifactSignature, releasePlan, resolveArtifacts, versionProblem, writeChecksums } from "./release.mjs";
import { cachedElectronArchive, electronArchiveName, electronCacheRoot, findVerifiedArchive, releaseEnvironment } from "./lib/release-network.mjs";
import { checkCreatorVoice } from "./lib/creator-voice.mjs";
import { stageElectronApp } from "./lib/release-variants.mjs";

test("Desktop and DSH share the shell but have separate installed and source profiles", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const target = await mkdtemp(join(tmpdir(), "luban-desktop-stage-"));
  try {
    stageElectronApp(root, target, "desktop", "2.0.4");
    const source = JSON.parse(await readFile(join(root, "apps/desktop/package.json"), "utf8"));
    const installed = JSON.parse(await readFile(join(target, "package.json"), "utf8"));
    assert.equal(source.name, "luban-desktop-dev");
    assert.equal(installed.name, "luban-desktop");
    const dshDir = join(target, "dsh");
    stageElectronApp(root, dshDir, "desktop-dsh", "2.0.4");
    const dsh = JSON.parse(await readFile(join(dshDir, "package.json"), "utf8"));
    assert.equal(dsh.name, "luban-desktop-dsh");
    assert.equal(dsh.desktopName, "luban-desktop-dsh.desktop");
    assert.equal(dsh.version, "2.0.4");
    if (process.platform === "win32") {
      for (const dir of [target, dshDir]) {
        const fromDesktop = createRequire(join(dir, "workspace.cjs"));
        assert.equal(fromDesktop("iconv-lite").encode("中文", "cp936").toString("hex"), "d6d0cec4");
      }
    }
    assert.equal(new Set([source, installed, dsh].map(app => app.productName || app.name)).size, 3);
    assert.deepEqual(await readFile(join(dshDir, dsh.main)), await readFile(join(target, installed.main)));
    const { startsInWorkbench } = createRequire(import.meta.url)(join(dshDir, "open-mode.cjs"));
    assert.equal(startsInWorkbench(installed.name, []), true);
    for (const manifest of [source, dsh]) {
      assert.equal(startsInWorkbench(manifest.name, ["."]), false);
      assert.equal(startsInWorkbench(manifest.name, ["--workbench", "."]), true);
    }
    for (const file of ["icon.png", "icon.ico"]) {
      assert.ok((await readFile(join(dshDir, file))).length > 0);
    }
    await assert.rejects(readFile(join(dshDir, "node_modules", "sherpa-onnx-node", "package.json")), { code: "ENOENT" });
  } finally { await rm(target, { recursive: true, force: true }); }
});

test("Creator preflight checks host voice packages and Soul bundles its own copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "luban-creator-deps-"));
  const platform = process.platform === "win32" ? "win" : process.platform;
  const native = `sherpa-onnx-${platform}-${process.arch}`;
  const names = ["sherpa-onnx-node", native, "ws"];
  const lock = { packages: Object.fromEntries(names.map(name => [`node_modules/${name}`, { version: "2.0.4" }])) };
  /** @param {string} name @param {string} version */
  const install = async (name, version) => {
    const dir = join(root, "node_modules", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ version }));
  };
  try {
    await install("ws", "1.0.0");
    assert.throws(() => checkCreatorVoice(root, lock), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /sherpa-onnx-node@2\.0\.4 \(missing\)/);
      assert.ok(error.message.includes(native));
      assert.match(error.message, /ws@2\.0\.4 .*1\.0\.0/);
      assert.match(error.message, /npm ci --include=dev --include=optional/);
      return true;
    });
    for (const name of names) await install(name, "2.0.4");
    assert.deepEqual(checkCreatorVoice(root, lock), names);
    await writeFile(join(root, "package-lock.json"), JSON.stringify(lock));
    const source = join(root, "apps", "creator");
    await mkdir(join(source, "assets"), { recursive: true });
    await mkdir(join(root, "assets"));
    await writeFile(join(source, "package.json"), JSON.stringify({ name: "luban-creator", main: "main.cjs" }));
    for (const file of ["tray.png", "tray@2x.png"]) {
      await writeFile(join(source, "assets", file), "creator");
      await writeFile(join(root, "assets", `soul-${file}`), "soul");
    }
    const soul = join(root, "soul");
    assert.throws(() => stageElectronApp(root, soul, "soul", "2.0.4"), /web UI missing/);
    await mkdir(join(root, "dist", "web-ui"), { recursive: true });
    await writeFile(join(root, "dist", "web-ui", "creator.html"), "<html></html>");
    stageElectronApp(root, soul, "soul", "2.0.4");
    assert.deepEqual(JSON.parse(await readFile(join(soul, "package.json"), "utf8")), {
      name: "luban-soul", productName: "Soul", desktopName: "luban-soul.desktop", main: "main.cjs", version: "2.0.4",
    });
    for (const name of names) {
      assert.equal(JSON.parse(await readFile(join(soul, "node_modules", name, "package.json"), "utf8")).version, "2.0.4");
    }
    for (const file of ["tray.png", "tray@2x.png"]) {
      assert.equal(await readFile(join(soul, "assets", file), "utf8"), "soul");
      assert.equal(await readFile(join(source, "assets", file), "utf8"), "creator");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("version scheme counts patches 1-20 and rolls the minor over", () => {
  assert.equal(versionProblem("2.2.3"), null);
  assert.equal(versionProblem("2.3.1"), null);
  assert.match(versionProblem("2.2.0"), /patch must be 1-20/);
  assert.match(versionProblem("2.2.21"), /patch must be 1-20/);
  assert.match(versionProblem("v2.2.3"), /MAJOR\.MINOR\.PATCH/);
});

test("domestic Electron mirror defaults preserve explicit overrides", () => {
  assert.equal(releaseEnvironment({}).ELECTRON_MIRROR, "https://npmmirror.com/mirrors/electron/");
  assert.equal(releaseEnvironment({ ELECTRON_MIRROR: "https://example.org/" }).ELECTRON_MIRROR, "https://example.org/");
  assert.deepEqual(planned(["--kind", "exe"], "win32", "x64", "2.0.1").artifacts, ["luban-2.0.1-win-x64.exe"]);
});

/** @param {string[]} args @param {string} host @param {string} arch @param {string} version
 * @returns {import("./release.mjs").ReleasePlan} */
function planned(args, host, arch, version) {
  const result = releasePlan(args, host, arch, version);
  if ("help" in result) throw new Error(`expected a release plan for ${args.join(" ")}`);
  return result;
}

test("native platform and architecture artifact matrix", () => {
  /** @type {[string, string, string[]][]} */
  const matrix = [["linux", "linux", ["x64", "arm64"]], ["win32", "windows", ["x64"]], ["darwin", "macos", ["x64", "arm64"]]];
  for (const [host, platform, arches] of matrix) {
    for (const arch of arches) {
      const plan = planned([], host, arch, "2.0.1");
      assert.equal(plan.platform, platform);
      assert.equal(plan.artifacts.length, platform === "windows" ? 10 : 5);
      assert.deepEqual(plan.artifacts, ["cli", "desktop", "desktop-dsh", "creator", "soul"].flatMap(kind =>
        planned(["--kind", kind], host, arch, "2.0.1").artifacts));
      assert.equal(plan.script, `package-${platform}.mjs`);
      assert.ok(plan.artifacts.every(name => name.includes("2.0.1")));
    }
  }
  assert.deepEqual(planned(["--kind", "desktop"], "linux", "x64", "2.0.1").artifacts, ["luban-desktop_2.0.1_amd64.deb"]);
  assert.deepEqual(planned(["--kind", "desktop-dsh"], "linux", "x64", "2.0.1").artifacts, ["luban-desktop-dsh_2.0.1_amd64.deb"]);
  assert.deepEqual(planned(["--kind", "cli"], "win32", "x64", "2.0.1").artifacts, ["luban-cli-2.0.1-win-x64.zip", "luban-cli-2.0.1-win-x64-setup.exe"]);
  assert.deepEqual(planned(["--kind", "setup"], "win32", "x64", "2.0.1").artifacts, ["luban-2.0.1-win-x64-setup.exe"]);
  // Every macOS GUI app ships a disk image with its own ZIP fallback.
  assert.deepEqual(planned(["--platform", "mac", "--dry-run"], "darwin", "arm64", "2.0.1").artifacts, [
    "luban-cli-2.0.1-mac-arm64.zip", "luban-desktop-2.0.1-mac-arm64.dmg",
    "luban-desktop-dsh-2.0.1-mac-arm64.dmg",
    "luban-creator-2.0.1-mac-arm64.dmg", "luban-soul-2.0.1-mac-arm64.dmg",
  ]);
  assert.deepEqual(planned(["--platform", "mac"], "darwin", "x64", "2.0.1").fallbacks, [
    null, "luban-desktop-2.0.1-mac-x64.zip", "luban-desktop-dsh-2.0.1-mac-x64.zip",
    "luban-creator-2.0.1-mac-x64.zip", "luban-soul-2.0.1-mac-x64.zip",
  ]);
  assert.deepEqual(planned(["--kind", "soul"], "linux", "x64", "2.0.1").artifacts, ["luban-soul_2.0.1_amd64.deb"]);
  assert.deepEqual(planned(["--kind", "soul"], "linux", "arm64", "2.0.1").artifacts, ["luban-soul_2.0.1_arm64.deb"]);
  assert.deepEqual(planned(["--kind", "desktop"], "linux", "x64", "2.0.1").fallbacks, [null]);
  assert.deepEqual(planned(["--kind", "creator"], "darwin", "arm64", "2.0.1").artifacts, ["luban-creator-2.0.1-mac-arm64.dmg"]);
  assert.deepEqual(planned(["--kind", "creator"], "linux", "x64", "2.0.1").artifacts, ["luban-creator_2.0.1_amd64.deb"]);
  assert.deepEqual(planned(["--kind", "creator"], "linux", "arm64", "2.0.1").artifacts, ["luban-creator_2.0.1_arm64.deb"]);
  assert.deepEqual(planned(["--kind", "creator"], "win32", "x64", "2.0.1").artifacts, ["luban-creator-2.0.1-win-x64.zip", "luban-creator-2.0.1-win-x64-setup.exe"]);
});

test("rejects invalid options and cross compilation before starting builds", () => {
  for (const args of [["--platform", "windows"], ["--kind", "bad"], ["--platform"], ["--bogus"], ["--platform", "other"]]) {
    assert.throws(() => releasePlan(args, "linux", "x64"));
  }
  // The installer wraps the Windows single-file build only.
  assert.throws(() => releasePlan(["--kind", "setup"], "linux", "x64"));
  assert.throws(() => releasePlan([], "win32", "arm64"));
  assert.throws(() => releasePlan([], "freebsd", "x64"));
  assert.equal(planned(["--dry-run"], "linux", "arm64", "2.0.1").dryRun, true);
  assert.deepEqual(releasePlan(["--help"]), { help: true });
});

test("macOS desktop prefers the dmg and falls back to the zip", async () => {
  const dir = await mkdtemp(join(tmpdir(), "luban-release-dmg-"));
  try {
    const plan = planned(["--kind", "desktop"], "darwin", "arm64", "2.0.1");
    const dmgName = plan.artifacts[0];
    const fallback = plan.fallbacks[0];
    assert.ok(fallback);
    const dmg = join(dir, dmgName);
    const zip = join(dir, fallback);
    await writeFile(dmg, "image");
    await writeFile(zip, "archive");
    // The image wins while both survive in release/.
    assert.deepEqual(await resolveArtifacts(dir, plan.artifacts, plan.fallbacks), [dmgName]);
    await rm(dmg);
    assert.deepEqual(await resolveArtifacts(dir, plan.artifacts, plan.fallbacks), [fallback]);
    // A zip left from an earlier run does not count as this run's output.
    const stale = new Map([[fallback, await artifactSignature(dir, fallback)]]);
    await assert.rejects(resolveArtifacts(dir, plan.artifacts, plan.fallbacks, stale), /No fresh package/);
    await rm(zip);
    await assert.rejects(resolveArtifacts(dir, plan.artifacts, plan.fallbacks), /No fresh package/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("checksums cover exactly selected nonempty artifacts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "luban-release-test-"));
  try {
    await writeFile(join(dir, "app.zip"), "abc");
    await writeFile(join(dir, "old.zip"), "not part of this release");
    await writeChecksums(dir, ["app.zip"], "SHA256SUMS.txt");
    assert.equal(await readFile(join(dir, "SHA256SUMS.txt"), "utf8"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  app.zip\n");
    await assert.rejects(writeChecksums(dir, ["missing.zip"], "bad.txt"));
    await writeFile(join(dir, "empty.zip"), "");
    await assert.rejects(writeChecksums(dir, ["empty.zip"], "bad.txt"), /empty artifact/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test("a verified Electron archive is reused whatever mirror downloaded it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "luban-electron-cache-"));
  try {
    const name = electronArchiveName("44.4.5", "darwin", "x64");
    assert.equal(name, "electron-v44.4.5-darwin-x64.zip");
    // Two mirrors means two directories; only the matching bytes count.
    await mkdir(join(dir, "npmmirror-key"), { recursive: true });
    await mkdir(join(dir, "github-key"), { recursive: true });
    await writeFile(join(dir, "npmmirror-key", name), "half a download");
    await writeFile(join(dir, "github-key", name), "abc");
    const sha256abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    assert.equal(findVerifiedArchive(dir, name, sha256abc), join(dir, "github-key", name));
    assert.equal(findVerifiedArchive(dir, name, "0".repeat(64)), null);
    // Without published checksums the first directory (sorted) is used as-is.
    assert.equal(findVerifiedArchive(dir, name), join(dir, "github-key", name));
    assert.equal(findVerifiedArchive(join(dir, "absent"), name), null);
    assert.equal(electronCacheRoot({ ELECTRON_CACHE: dir }), dir);
    assert.ok(isAbsolute(electronCacheRoot({})));
    // Nothing cached for this host means no archive, not an exception.
    assert.equal(cachedElectronArchive(join(dir, "no-node-modules")), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
