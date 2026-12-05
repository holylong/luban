import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recentEntry, shortenHome } from "./recent-menu.cjs";

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "luban-recent-menu-"));
  const root = join(dir, "project");
  mkdirSync(join(root, "src", "web", "client"), { recursive: true });
  return { dir, root };
}

test("a recent file is labelled with its name, not the whole path", () => {
  const { dir, root } = sandbox();
  try {
    assert.deepEqual(recentEntry(join(root, "src", "web", "client", "desktop.tsx"), root, "file"),
      { label: "desktop.tsx", detail: "src/web/client" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a file at the project root carries no folder hint", () => {
  const { dir, root } = sandbox();
  try {
    assert.deepEqual(recentEntry(join(root, "README.md"), root, "file"), { label: "README.md", detail: "" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a recent folder keeps the parent that tells it apart", () => {
  const { dir, root } = sandbox();
  try {
    assert.deepEqual(recentEntry(root, root, "folder"), { label: "project", detail: shortenHome(dir) });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a file outside the project falls back to its absolute folder", () => {
  const { dir, root } = sandbox();
  try {
    const outside = join(dir, "elsewhere", "a.ts");
    assert.deepEqual(recentEntry(outside, root, "file"), { label: "a.ts", detail: shortenHome(join(dir, "elsewhere")) });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the home folder is abbreviated so the hint stays short", () => {
  const home = shortenHome(process.env.HOME || process.env.USERPROFILE || "");
  assert.equal(home, "~");
});
