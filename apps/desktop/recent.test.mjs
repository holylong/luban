import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRecent } from "./recent.cjs";

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "luban-recent-"));
  const root = join(dir, "project");
  mkdirSync(root, { recursive: true });
  return { dir, root, store: join(dir, "recent.json") };
}

test("recent files keep the newest first and survive a restart", () => {
  const { dir, root, store } = sandbox();
  try {
    const recent = createRecent(store);
    recent.rememberFile(root, "src/a.ts");
    recent.rememberFile(root, "src/b.ts");
    // Re-opening the same file moves it to the front instead of duplicating it.
    recent.rememberFile(root, "src/a.ts");
    assert.deepEqual(createRecent(store).list(root, () => true).files, ["src/a.ts", "src/b.ts"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("history is per project root", () => {
  const { dir, root, store } = sandbox();
  try {
    const recent = createRecent(store);
    recent.rememberFile(root, "src/a.ts");
    recent.rememberFile(join(dir, "other"), "src/z.ts");
    assert.deepEqual(recent.list(root, () => true).files, ["src/a.ts"]);
    assert.deepEqual(recent.list(join(dir, "other"), () => true).files, ["src/z.ts"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("deleted files and folders are not offered", () => {
  const { dir, root, store } = sandbox();
  try {
    const recent = createRecent(store);
    recent.rememberFolder(root);
    recent.rememberFolder(join(dir, "gone"));
    recent.rememberFile(root, "src/a.ts");
    const listed = recent.list(root, path => path === "src/a.ts");
    assert.deepEqual(listed.folders, [root]);
    assert.deepEqual(listed.files, ["src/a.ts"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a corrupt history file starts empty instead of failing", () => {
  const { dir, root, store } = sandbox();
  try {
    writeFileSync(store, "{not json");
    const recent = createRecent(store);
    assert.deepEqual(recent.list(root, () => true), { folders: [], files: [] });
    recent.rememberFolder(root);
    assert.deepEqual(createRecent(store).list(root, () => true).folders, [root]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
