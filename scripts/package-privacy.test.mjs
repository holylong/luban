import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPackagePath, checkPackList, checkStagingTree } from "./lib/package-privacy.mjs";

/** @type {{files: string[]}} */
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const paths = ["package.json", "LICENSE", "dist/cli.js", "dist/web-ui/mobile-integrity.json", "dist/web-ui/assets/main-AB_1.css", ...manifest.files.filter(file => file !== "dist")];

test("only reviewed documents and build products may ship through npm", () => {
  checkPackList(paths, manifest.files);
  for (const rule of ["docs", "docs/", "docs/*.md", "docs/**"]) {
    assert.throws(() => checkPackList(paths, [...manifest.files, rule]), /individual files|invalid package path/u);
  }
  for (const extra of ["docs/private-note.md", "README.local.md", "dist/notes.txt", "dist/web-ui/debug.json"]) {
    assert.throws(() => checkPackList([...paths, extra], manifest.files), /Unexpected npm package/u);
  }
  assert.throws(() => checkPackList(paths.filter(path => path !== "dist/cli.js"), manifest.files), /Missing package file/u);
});

test("private runtime files are rejected even in a bundled plugin or an explicit allowlist", () => {
  for (const name of ["luban-export-test.md", "session-test.md", "codex-session-1.md", "heap.heapsnapshot", "capture.heapprofile",
    ".env.local", "provider-auth.json", ".npmrc", "config.json", "doubao.key", "key.pem", "relay.env", ".luban/log", "debug.jsonl"]) {
    assert.throws(() => checkPackagePath(`app\\plugins\\${name.toUpperCase()}`), /Private/u);
    const extra = `docs/${name}`;
    assert.throws(() => checkPackList([...paths, extra], [...manifest.files, extra]), /Private/u);
  }
});

test("scan native staging before archiving without following external links", t => {
  const root = mkdtempSync(join(tmpdir(), "luban-pack-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "payload");
  mkdirSync(dir);
  writeFileSync(join(dir, "main.cjs"), "");
  checkStagingTree(dir);
  const secret = join(dir, "provider-auth.json");
  writeFileSync(secret, "");
  assert.throws(() => checkStagingTree(dir), /Private/u);
  rmSync(secret);
  if (process.platform !== "win32") {
    symlinkSync("main.cjs", join(dir, "internal"));
    checkStagingTree(dir);
    writeFileSync(join(root, "local"), "");
    symlinkSync("../local", join(dir, "external"));
    assert.throws(() => checkStagingTree(dir), /External package link/u);
  }
});
