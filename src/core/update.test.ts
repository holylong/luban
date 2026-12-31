import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  askpassScript, checkForUpdate, cliInstallRoot, compareVersions, currentKind, debInstallAttempts,
  downloadUpdate, githubAssetNames, installDeb, installStep, installUpdate, isNewer, parseVersionText,
  platformLabel, summarizeReleaseNotes, type DebInstallEnvironment, type UpdateArtifact,
} from "./update.js";

const digest = (body: Uint8Array | string) => createHash("sha256").update(body).digest("hex");

// Two install cases build a real archive with the `zip` CLI. Minimal containers and
// Windows developer machines do not ship it; skip rather than fail on a missing tool.
const hasZip = spawnSync("zip", ["-v"], { stdio: "ignore" }).status === 0;

function artifactFrom(body: string, overrides: Partial<UpdateArtifact> = {}): UpdateArtifact {
  return {
    version: "2.7.12",
    publishedAt: "2026-11-20T09:00:00.000Z",
    notes: "从 GitHub Releases 直接下载",
    file: "luban-cli-2.7.12-mac-x64.zip",
    url: "https://github.com/holylong/luban/releases/download/v2.7.12/luban-cli-2.7.12-mac-x64.zip",
    sha256: digest(body),
    size: Buffer.byteLength(body),
    kind: "cli",
    platform: "darwin",
    arch: "x64",
    ...overrides,
  };
}

/** A fetch that answers with one canned JSON body and records the URL it saw. */
function jsonFetch(payload: unknown) {
  const calls: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("release notes summary", () => {
  it("keeps the changelog section and drops the per-platform file list", () => {
    const body = "## 更新内容\n\n- 滚动条变宽\n- 面板限高\n\n## 安装包\n\n**Linux**\n\n- `luban-cli_2.10.10_amd64.deb`：终端版。\n";
    expect(summarizeReleaseNotes(body)).toBe("- 滚动条变宽\n- 面板限高");
  });

  it("caps a long changelog at a line boundary and never reaches the file list", () => {
    const body = `## 更新内容\n${Array.from({ length: 40 }, (_, index) => `- 第 ${index} 条：${"很长的说明".repeat(3)}`).join("\n")}\n## 安装包\n- luban-desktop_2.10.10_amd64.deb\n`;
    const summary = summarizeReleaseNotes(body, 120);
    expect(summary.length).toBeLessThanOrEqual(121);
    expect(summary.endsWith("…")).toBe(true);
    expect(summary.startsWith("- 第 0 条")).toBe(true);
    expect(summary).not.toContain("安装包");
  });

  it("never answers an empty or heading-only body with a blank dialog", () => {
    expect(summarizeReleaseNotes(undefined)).toBe("");
    expect(summarizeReleaseNotes("   ")).toBe("");
    expect(summarizeReleaseNotes("## 更新内容")).toBe("## 更新内容");
    expect(summarizeReleaseNotes("只有一句话，没有标题")).toBe("只有一句话，没有标题");
  });
});

describe("versions", () => {
  it("compares numerically, not as strings", () => {
    expect(compareVersions("2.7.12", "2.7.9")).toBe(1);
    expect(compareVersions("2.7.9", "2.7.12")).toBe(-1);
    expect(compareVersions("2.8.1", "2.7.20")).toBe(1);
    expect(compareVersions("2.7.12", "2.7.12")).toBe(0);
    expect(isNewer("2.7.12", "2.7.11")).toBe(true);
    expect(isNewer("2.7.11", "2.7.11")).toBe(false);
  });

  it("treats junk as older than everything and ignores build suffixes", () => {
    expect(parseVersionText("2.7.12")).toEqual([2, 7, 12]);
    expect(parseVersionText("2.7")).toBeUndefined();
    expect(compareVersions("", "1.0.1")).toBe(-1);
    expect(compareVersions("nonsense", "1.0.1")).toBe(-1);
  });
});

describe("endpoints", () => {
  it("reads the product from the environment", () => {
    expect(currentKind({})).toBe("cli");
    expect(currentKind({ LUBAN_UPDATE_KIND: "desktop" })).toBe("desktop");
    expect(currentKind({ LUBAN_UPDATE_KIND: "desktop-dsh" })).toBe("desktop-dsh");
    expect(currentKind({ LUBAN_UPDATE_KIND: "creator" })).toBe("creator");
    expect(currentKind({ LUBAN_UPDATE_KIND: "soul" })).toBe("soul");
    expect(currentKind({ LUBAN_UPDATE_KIND: "whatever" })).toBe("cli");
  });
});

describe("checkForUpdate", () => {
  const base = { currentVersion: "2.7.18", kind: "cli" as const, platform: "darwin", arch: "x64" };
  const release = (assets: Record<string, unknown>[], tag = "v2.7.19") => ({
    tag_name: tag,
    body: "## 更新内容\n\n- 编译好的安装包直接从 GitHub Releases 下载",
    published_at: "2026-11-20T12:05:00Z",
    assets,
  });
  const asset = (name: string, body = "zip bytes") => ({
    name,
    size: Buffer.byteLength(body),
    digest: `sha256:${digest(body)}`,
    browser_download_url: `https://github.com/holylong/luban/releases/download/v2.7.19/${name}`,
  });

  it("reports the asset for this triple and takes the URL off the release page", async () => {
    const { impl, calls } = jsonFetch(release([asset("luban-cli-2.7.19-mac-x64.zip")]));
    const check = await checkForUpdate({ ...base, fetchImpl: impl });
    expect(check.status).toBe("available");
    expect(check.latest).toBe("2.7.19");
    expect(check.artifact).toMatchObject({
      file: "luban-cli-2.7.19-mac-x64.zip",
      url: "https://github.com/holylong/luban/releases/download/v2.7.19/luban-cli-2.7.19-mac-x64.zip",
      size: Buffer.byteLength("zip bytes"),
      sha256: digest("zip bytes"),
    });
    expect(calls).toEqual(["https://api.github.com/repos/holylong/luban/releases/latest"]);
  });

  it("says up to date when the newest release is not newer", async () => {
    const equal = jsonFetch(release([asset("luban-cli-2.7.18-mac-x64.zip")], "v2.7.18"));
    expect((await checkForUpdate({ ...base, fetchImpl: equal.impl })).status).toBe("current");
    const older = jsonFetch(release([], "v2.7.17"));
    expect((await checkForUpdate({ ...base, fetchImpl: older.impl })).status).toBe("current");
  });

  it("honours a skipped version but still reports it", async () => {
    const { impl } = jsonFetch(release([asset("luban-cli-2.7.19-mac-x64.zip")]));
    const check = await checkForUpdate({ ...base, skippedVersion: "2.7.19", fetchImpl: impl });
    expect(check.status).toBe("skipped");
    expect(check.artifact?.version).toBe("2.7.19");
  });

  it("distinguishes 'newer exists but nothing for me' from 'unreachable'", async () => {
    const { impl } = jsonFetch(release([asset("luban-cli-2.7.19-win-x64.zip")]));
    const check = await checkForUpdate({ ...base, fetchImpl: impl });
    expect(check.status).toBe("no-build");
    expect(check.latest).toBe("2.7.19");
    expect(check.reason).toContain("darwin-x64");
  });

  it("never throws when the network or the answer is broken", async () => {
    const offline = (async () => { throw new Error("ENOTFOUND"); }) as unknown as typeof fetch;
    const dropped = await checkForUpdate({ ...base, fetchImpl: offline });
    expect(dropped.status).toBe("unreachable");
    expect(dropped.reason).toContain("GitHub");

    const failing = (async () => new Response("boom", { status: 502 })) as unknown as typeof fetch;
    expect((await checkForUpdate({ ...base, fetchImpl: failing })).status).toBe("unreachable");

    const junk = (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    expect((await checkForUpdate({ ...base, fetchImpl: junk })).status).toBe("unreachable");
  });

  it("ignores an asset whose sha256 GitHub did not publish", async () => {
    const broken = { ...asset("luban-cli-2.7.19-mac-x64.zip"), digest: undefined };
    const { impl } = jsonFetch(release([broken]));
    const check = await checkForUpdate({ ...base, fetchImpl: impl });
    expect(check.artifact).toBeUndefined();
    expect(check.status).toBe("no-build");
  });

  it("only offers Desktop DSH its own release even when Desktop ships alongside it", async () => {
    const dsh = { ...base, kind: "desktop-dsh" as const };
    const classic = asset("luban-desktop-2.7.19-mac-x64.dmg");
    const chat = asset("luban-desktop-dsh-2.7.19-mac-x64.dmg");
    const both = jsonFetch(release([classic, chat]));
    expect((await checkForUpdate({ ...dsh, fetchImpl: both.impl })).artifact)
      .toMatchObject({ file: chat.name, kind: "desktop-dsh" });
    expect((await checkForUpdate({ ...base, kind: "desktop", fetchImpl: jsonFetch(release([chat, classic])).impl })).artifact)
      .toMatchObject({ file: classic.name, kind: "desktop" });
    const missing = jsonFetch(release([classic]));
    expect((await checkForUpdate({ ...dsh, fetchImpl: missing.impl })).status).toBe("no-build");
    expect(githubAssetNames("desktop-dsh", "win32", "x64", "2.7.19"))
      .toEqual(["luban-desktop-dsh-2.7.19-win-x64-setup.exe"]);
    expect(githubAssetNames("desktop-dsh", "linux", "x64", "2.7.19"))
      .toEqual(["luban-desktop-dsh_2.7.19_amd64.deb"]);
  });

  it.each(["desktop", "desktop-dsh"] as const)("only offers the matching Windows setup for %s", async kind => {
    const options = { ...base, kind, platform: "win32" };
    const other = kind === "desktop" ? "desktop-dsh" : "desktop";
    const setup = asset(`luban-${kind}-2.7.19-win-x64-setup.exe`, "setup bytes");
    const alternatives = [
      asset(`luban-${kind}-2.7.19-win-x64.zip`),
      asset(`luban-${other}-2.7.19-win-x64-setup.exe`),
      asset(`luban-${kind}-2.7.19-win-arm64-setup.exe`),
      asset(`luban-${kind}-2.7.18-win-x64-setup.exe`),
    ];
    const both = jsonFetch(release([...alternatives, setup]));
    const check = await checkForUpdate({ ...options, fetchImpl: both.impl });
    expect(check.status).toBe("available");
    expect(check.artifact).toMatchObject({
      kind, file: setup.name, url: setup.browser_download_url, sha256: digest("setup bytes"), size: setup.size,
    });
    for (const assets of [alternatives, [...alternatives, { ...setup, digest: undefined }]]) {
      const partial = await checkForUpdate({ ...options, fetchImpl: jsonFetch(release(assets)).impl });
      expect(partial.status).toBe("no-build");
      expect(partial.artifact).toBeUndefined();
    }
  });

  it("prefers the dmg on macOS and falls back to the zip", async () => {
    const gui = { ...base, kind: "desktop" as const, arch: "arm64" };
    const both = jsonFetch(release([
      asset("luban-desktop-2.7.19-mac-arm64.zip"),
      asset("luban-desktop-2.7.19-mac-arm64.dmg"),
    ]));
    expect((await checkForUpdate({ ...gui, fetchImpl: both.impl })).artifact?.file)
      .toBe("luban-desktop-2.7.19-mac-arm64.dmg");

    const zipOnly = jsonFetch(release([asset("luban-desktop-2.7.19-mac-arm64.zip")]));
    expect((await checkForUpdate({ ...gui, fetchImpl: zipOnly.impl })).artifact?.file)
      .toBe("luban-desktop-2.7.19-mac-arm64.zip");
  });

  it("names the asset each platform actually ships", () => {
    expect(githubAssetNames("desktop", "darwin", "arm64", "2.7.19"))
      .toEqual(["luban-desktop-2.7.19-mac-arm64.dmg", "luban-desktop-2.7.19-mac-arm64.zip"]);
    expect(githubAssetNames("cli", "win32", "x64", "2.7.19")).toEqual(["luban-cli-2.7.19-win-x64.zip"]);
    expect(githubAssetNames("soul", "win32", "x64", "2.7.19")).toEqual(["luban-soul-2.7.19-win-x64.zip"]);
    expect(githubAssetNames("soul", "darwin", "arm64", "2.7.19"))
      .toEqual(["luban-soul-2.7.19-mac-arm64.dmg", "luban-soul-2.7.19-mac-arm64.zip"]);
    expect(githubAssetNames("soul", "linux", "x64", "2.7.19")).toEqual(["luban-soul_2.7.19_amd64.deb"]);
    expect(githubAssetNames("desktop", "linux", "x64", "2.7.19")).toEqual(["luban-desktop_2.7.19_amd64.deb"]);
    expect(githubAssetNames("cli", "freebsd", "x64", "2.7.19")).toEqual([]);
  });
});

describe("downloadUpdate", () => {
  it("writes the file and reports progress", async () => {
    const body = "installer bytes";
    const artifact = artifactFrom(body);
    const directory = await mkdtemp(join(tmpdir(), "luban-dl-"));
    const progress: number[] = [];
    const fetchImpl = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
    const path = await downloadUpdate(artifact, {
      directory,
      fetchImpl,
      onProgress: (received) => progress.push(received),
    });
    expect(readFileSync(path, "utf8")).toBe(body);
    expect(path.endsWith(artifact.file)).toBe(true);
    expect(progress.at(-1)).toBe(artifact.size);
    expect(existsSync(`${path}.part`)).toBe(false);
  });

  it("refuses bytes that do not match the advertised checksum", async () => {
    const artifact = artifactFrom("the real file");
    const directory = await mkdtemp(join(tmpdir(), "luban-dl-"));
    // Same length, different bytes: this must fail on the digest, not on size.
    const fetchImpl = (async () => new Response("the real filf", { status: 200 })) as unknown as typeof fetch;
    await expect(downloadUpdate(artifact, { directory, fetchImpl })).rejects.toThrow(/校验失败/u);
    expect(await readdir(directory)).toEqual([]);
  });

  it("refuses a short body and a missing file", async () => {
    const artifact = artifactFrom("0123456789");
    const directory = await mkdtemp(join(tmpdir(), "luban-dl-"));
    const truncated = (async () => new Response("0123", { status: 200 })) as unknown as typeof fetch;
    await expect(downloadUpdate(artifact, { directory, fetchImpl: truncated })).rejects.toThrow(/不完整/u);
    expect(await readdir(directory)).toEqual([]);

    const missing = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
    await expect(downloadUpdate(artifact, { directory, fetchImpl: missing })).rejects.toThrow(/HTTP 404/u);
  });
});

describe("cli install", () => {
  it("finds an unpacked bundle but never a source checkout", async () => {
    expect(cliInstallRoot()).toBeUndefined();
    const root = await mkdtemp(join(tmpdir(), "luban-root-"));
    writeFileSync(join(root, "luban"), "#!/bin/sh\n");
    writeFileSync(join(root, "node"), "binary");
    mkdirSync(join(root, "app"));
    writeFileSync(join(root, "app", "package.json"), "{}");
    expect(cliInstallRoot(join(root, "app", "package.json"))).toBe(realpathSync(root));
  });

  it.skipIf(!hasZip)("swaps the folder in once the old process is gone", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "luban-install-"));
    const home = join(workspace, "home");
    const root = join(workspace, "luban-cli-2.7.11-mac-x64");
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "luban"), "old launcher\n");
    writeFileSync(join(root, "node"), "old node");
    writeFileSync(join(root, "app", "package.json"), '{"version":"2.7.11"}');

    const payload = join(workspace, "payload", "luban-cli-2.7.12-mac-x64");
    mkdirSync(join(payload, "app"), { recursive: true });
    writeFileSync(join(payload, "luban"), "new launcher\n");
    writeFileSync(join(payload, "node"), "new node");
    writeFileSync(join(payload, "app", "package.json"), '{"version":"2.7.12"}');
    const archive = join(workspace, "update.zip");
    const zipped = spawn("zip", ["-qr", archive, "luban-cli-2.7.12-mac-x64"], { cwd: join(workspace, "payload") });
    await new Promise((resolve) => zipped.on("close", resolve));
    expect(existsSync(archive)).toBe(true);

    // Stand in for "the running luban": a process that exits quickly.
    const victim = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600)"], { stdio: "ignore" });
    const result = await installUpdate(artifactFrom("ignored"), archive, { kind: "cli", root, home, waitForPid: victim.pid });
    expect(result).toMatchObject({ ok: true, target: root, restart: "manual" });
    // The swap must not happen while the old process is alive.
    expect(readFileSync(join(root, "luban"), "utf8")).toBe("old launcher\n");

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && readFileSync(join(root, "luban"), "utf8") !== "new launcher\n") {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(readFileSync(join(root, "luban"), "utf8")).toBe("new launcher\n");
    expect(JSON.parse(readFileSync(join(root, "app", "package.json"), "utf8")).version).toBe("2.7.12");
    // The backup is removed by the same script a moment later.
    while (Date.now() < deadline && existsSync(`${root}.old`)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(existsSync(`${root}.old`)).toBe(false);
  }, 40_000);

  it("refuses a source checkout instead of rewriting it", async () => {
    const archive = join(await mkdtemp(join(tmpdir(), "luban-install-")), "nothing.zip");
    await writeFile(archive, "not a zip");
    await expect(installUpdate(artifactFrom("x"), archive, { kind: "cli", root: undefined })).rejects.toThrow(/源码目录/u);
  });

  it.skipIf(!hasZip)("refuses an archive without a launcher", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "luban-install-"));
    const root = join(workspace, "root");
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "luban"), "#!/bin/sh\n");
    writeFileSync(join(root, "node"), "node");
    mkdirSync(join(workspace, "payload", "luban-cli-9.9.9-mac-x64", "app"), { recursive: true });
    await writeFile(join(workspace, "payload", "luban-cli-9.9.9-mac-x64", "README"), "no launcher");
    const archive = join(workspace, "bad.zip");
    const zipped = spawn("zip", ["-qr", archive, "luban-cli-9.9.9-mac-x64"], { cwd: join(workspace, "payload") });
    await new Promise((resolve) => zipped.on("close", resolve));
    await expect(installUpdate(artifactFrom("x"), archive, { kind: "cli", root, home: join(workspace, "home") }))
      .rejects.toThrow(/没有 luban 启动脚本/u);
  }, 30_000);
});

describe("platform installers", () => {
  // The 2.11.13 report: clicking 升级 on Ubuntu downloaded a Linux deb and then
  // failed with "桌面版安装包是 macOS 的 dmg". Every non-CLI artifact used to go
  // straight to the dmg installer, so the platform never got a say.
  it("picks the installer from the package the platform ships", () => {
    expect(installStep("desktop", "linux", "/tmp/luban-desktop_2.11.14_amd64.deb")).toBe("deb");
    expect(installStep("cli", "linux", "/tmp/luban-cli_2.11.14_amd64.deb")).toBe("deb");
    expect(installStep("desktop", "darwin", "/tmp/luban-desktop-2.11.14-mac-x64.dmg")).toBe("dmg");
    expect(installStep("cli", "darwin", "/tmp/luban-cli-2.11.14-mac-x64.zip")).toBe("portable");
    // A wrong-platform package is never an installer, on any platform.
    expect(installStep("desktop", "linux", "/tmp/luban-desktop-2.11.14-mac-x64.dmg")).toBe("unsupported");
    expect(installStep("desktop", "darwin", "/tmp/luban-desktop_2.11.14_amd64.deb")).toBe("unsupported");
    const setup = "luban-desktop-2.11.14-win-x64-setup.exe";
    expect(installStep("desktop", "win32", setup)).toBe("setup");
    expect(installStep("desktop-dsh", "win32", "luban-desktop-dsh-2.11.14-win-x64-setup.exe")).toBe("setup");
    expect(installStep("desktop", "linux", setup)).toBe("unsupported");
    expect(installStep("desktop", "win32", "luban.exe")).toBe("unsupported");
    expect(installStep("desktop", "win32", "/tmp/luban-desktop-2.11.14-win-x64.zip")).toBe("unsupported");
  });

  it.skipIf(process.platform !== "win32")("opens the verified Desktop installer and reports launch failures with its path", async () => {
    const body = "installer bytes";
    const file = `luban-desktop-2.7.12-win-${process.arch}-setup.exe`;
    const artifact = artifactFrom(body, {
      kind: "desktop", platform: "win32", arch: process.arch, file,
      url: `https://github.com/holylong/luban/releases/download/v2.7.12/${file}`,
    });
    const directory = await mkdtemp(join(tmpdir(), "luban setup-"));
    const path = await downloadUpdate(artifact, { directory, fetchImpl: async () => new Response(body) });
    const opened: string[] = [];
    const openWindowsSetup = async (target: string) => {
      opened.push(target);
      return "";
    };
    expect(await installUpdate(artifact, path, { openWindowsSetup })).toMatchObject({
      ok: true, restart: "manual", installerLaunched: true,
    });
    expect(opened).toEqual([join(directory, file)]);
    await expect(installUpdate(artifact, path, { openWindowsSetup: async () => "access denied" }))
      .rejects.toMatchObject({ message: expect.stringContaining("access denied"), hint: expect.stringContaining(path) });
    await expect(installUpdate(artifact, path, { kind: "desktop-dsh", openWindowsSetup }))
      .rejects.toThrow(/不匹配/u);
    await expect(installUpdate(artifact, join(directory, "other-setup.exe"), { openWindowsSetup }))
      .rejects.toThrow(/不匹配/u);
    await expect(installUpdate(artifact, `${path}.zip`, { openWindowsSetup }))
      .rejects.toThrow(/不能自动安装/u);
    expect(opened).toHaveLength(1);
  });

  it("names the platform the way the installer messages should", () => {
    expect(platformLabel("linux")).toBe("Linux");
    expect(platformLabel("darwin")).toBe("macOS");
    expect(platformLabel("win32")).toBe("Windows");
  });

  it.skipIf(process.platform !== "linux")("refuses a macOS dmg with the reason a Linux user can act on", async () => {
    const dmg = artifactFrom("dmg bytes", { kind: "desktop", file: "luban-desktop-2.11.14-mac-x64.dmg" });
    const path = join(await mkdtemp(join(tmpdir(), "luban-install-")), dmg.file);
    await writeFile(path, "not a real disk image");
    await expect(installUpdate(dmg, path, { kind: "desktop" })).rejects.toThrow(/macOS 的安装包/u);
    await expect(installUpdate(dmg, path, { kind: "desktop" })).rejects.toThrow(/当前系统是 Linux/u);
  });

  it("treats an asset for another platform as no build at all", async () => {
    // A release that only carries the macOS dmg must not become a 130 MB
    // download on Linux; the client says "no build for me" instead.
    const base = { currentVersion: "2.11.13", kind: "desktop" as const, platform: "linux", arch: "x64" };
    const dmg = {
      name: "luban-desktop-2.11.14-mac-x64.dmg", size: 2048, digest: `sha256:${digest("dmg bytes")}`,
      browser_download_url: "https://github.com/holylong/luban/releases/download/v2.11.14/luban-desktop-2.11.14-mac-x64.dmg",
    };
    const { impl } = jsonFetch({ tag_name: "v2.11.14", body: "", published_at: "", assets: [dmg] });
    const check = await checkForUpdate({ ...base, fetchImpl: impl });
    expect(check.artifact).toBeUndefined();
    expect(check.status).toBe("no-build");
    expect(check.reason).toContain("linux-x64");

    const deb = {
      name: "luban-desktop_2.11.14_amd64.deb", size: 2048, digest: `sha256:${digest("deb bytes")}`,
      browser_download_url: "https://github.com/holylong/luban/releases/download/v2.11.14/luban-desktop_2.11.14_amd64.deb",
    };
    const good = jsonFetch({ tag_name: "v2.11.14", body: "", published_at: "", assets: [deb] });
    const accepted = await checkForUpdate({ ...base, fetchImpl: good.impl });
    expect(accepted.status).toBe("available");
    expect(accepted.artifact?.file).toBe("luban-desktop_2.11.14_amd64.deb");
  });
});

describe("linux package install", () => {
  // The 2.12.10 report: on Ubuntu, 升级 failed instead of asking for a password.
  // The old ladder picked pkexec, or `sudo -n` — which means "fail rather than
  // ask" — so on a machine without a polkit agent there was nothing to type.
  const deb = "/tmp/updates/luban-desktop_2.12.11_amd64.deb";
  const environment = (over: Partial<DebInstallEnvironment> = {}): DebInstallEnvironment => ({
    deb, isRoot: false, has: () => true, hasTty: false, hasDisplay: true,
    askpass: "/tmp/updates/askpass.sh", ...over,
  });

  it("asks with the desktop's own dialogs when there is no terminal", () => {
    const attempts = debInstallAttempts(environment());
    expect(attempts.map(attempt => attempt.command)).toEqual(["sudo", "pkexec", "sudo"]);
    expect(attempts[0]!.args).toEqual(["-n", "dpkg", "-i", deb]);
    // polkit runs dpkg itself; the dialog is the prompt, so nothing is silent.
    expect(attempts[1]!.args).toEqual(["dpkg", "-i", deb]);
    expect(attempts[1]!.interactive).toBeFalsy();
    // sudo's askpass hook is the window the user can actually type into.
    expect(attempts[2]!.args).toEqual(["-A", "dpkg", "-i", deb]);
    expect(attempts[2]!.env?.SUDO_ASKPASS).toBe("/tmp/updates/askpass.sh");
  });

  it("prompts in the terminal when it has one, and does not double-ask", () => {
    const attempts = debInstallAttempts(environment({ hasTty: true }));
    expect(attempts.map(attempt => attempt.command)).toEqual(["sudo", "sudo"]);
    expect(attempts[1]!.interactive).toBe(true);
    expect(attempts[1]!.args.slice(0, 2)).toEqual(["-p", "luban 需要管理员密码："]);
    expect(attempts[1]!.args).not.toContain("-n");
    // A polkit dialog on top of a terminal prompt would ask the same thing twice.
    expect(attempts.some(attempt => attempt.command === "pkexec")).toBe(false);
  });

  it("goes straight to dpkg as root and skips every helper", () => {
    const attempts = debInstallAttempts(environment({ isRoot: true }));
    expect(attempts).toEqual([{ label: "dpkg（已是 root）", command: "dpkg", args: ["-i", deb] }]);
  });

  it("keeps polkit when sudo is not installed", () => {
    const attempts = debInstallAttempts(environment({ has: name => name === "pkexec" || name === "dpkg" }));
    expect(attempts.map(attempt => attempt.command)).toEqual(["pkexec"]);
  });

  it("writes an askpass helper that prints the password from a real dialog", () => {
    const script = askpassScript(deb);
    expect(script.startsWith("#!/bin/sh\n")).toBe(true);
    expect(script).toContain("zenity --password");
    expect(script).toContain("kdialog --password");
    expect(script).toContain("yad --entry --hide-text");
    expect(script).toContain("ssh-askpass");
    // Cancel must be a clean failure, not a hang waiting for a window.
    expect(script.trimEnd().endsWith("exit 1")).toBe(true);
    // Nothing reads the password from the caller's stdin: sudo owns that.
    expect(script).not.toMatch(/\bread\b/u);
    expect(script).toContain("luban-desktop_2.12.11_amd64.deb");
  });

  it("installs through whichever prompt answers, and explains when none can", async () => {
    // dpkg needs root and the fakes stand in for the helpers, so the case only
    // means something where the POSIX names exist.
    if (process.platform !== "linux") return;
    const dir = await mkdtemp(join(tmpdir(), "luban-deb-"));
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const log = join(dir, "calls.log");
    const fake = async (name: string, body: string) => {
      const path = join(bin, name);
      await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      chmodSync(path, 0o755);
    };
    await fake("dpkg", `printf '%s\\n' "dpkg $*" >> ${JSON.stringify(log)}`);
    await fake("sudo", `printf '%s\\n' "sudo $*" >> ${JSON.stringify(log)}\necho "sudo: a password is required" >&2\nexit 1`);
    await fake("pkexec", `printf '%s\\n' "pkexec $*" >> ${JSON.stringify(log)}\nexit 0`);
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath ?? "/usr/bin:/bin"}`;
    try {
      // sudo has no cached credential; polkit answers, so the upgrade runs.
      const installed = await installDeb(deb, { home: dir, tty: false, display: true });
      expect(installed).toMatchObject({ ok: true, restart: "manual" });
      const calls = readFileSync(log, "utf8").trim().split("\n");
      expect(calls[0]).toBe(`sudo -n dpkg -i ${deb}`);
      expect(calls[1]).toBe(`pkexec dpkg -i ${deb}`);

      // Nothing can ask: keep the package and name the command that finishes it.
      await fake("pkexec", 'echo "Error executing command as another user: Not authorized" >&2\nexit 1');
      const failure = await installDeb(deb, { home: dir, tty: false, display: false })
        .then(() => undefined, (error: { message: string; hint?: string }) => error);
      expect(failure?.message).toMatch(/管理员授权|安装 \.deb 失败/u);
      expect(failure?.hint).toContain(`sudo dpkg -i ${deb}`);
    } finally {
      process.env.PATH = savedPath;
    }
  });
});
