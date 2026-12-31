import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openWorkspace, workspaceArgument } from "./workspace-switch.js";

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "luban-switch-"))); });
afterEach(async () => { await rm(root, { force: true, recursive: true }); });

it("creates just one new directory relative to the displayed workspace, not cwd", async () => {
  const base = join(root, "old");
  await mkdir(base);
  const { create, path } = workspaceArgument('--create "../New Project"');
  const target = join(root, "New Project");
  await expect(openWorkspace(base, path, false)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(openWorkspace(base, path, create)).resolves.toBe(target);
  if (process.platform !== "win32") expect((await stat(target)).mode & 0o777).toBe(0o700);
  await expect(openWorkspace(base, path, true)).rejects.toMatchObject({ code: "EEXIST" });
  await expect(openWorkspace(base, target, false)).resolves.toBe(target);
  await expect(openWorkspace(base, "missing/new", true)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(base, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
  for (const arg of ["--create", "--unexpected path", "--create ''"]) expect(() => workspaceArgument(arg)).toThrow("用法");
});

it("refuses sensitive and root directories, file targets and existing symlinks for creates", async () => {
  const sensitive = join(root, ".ssh");
  await mkdir(sensitive);
  await writeFile(join(root, "file"), "keep");
  await symlink(sensitive, join(root, "alias"), "junction");
  await symlink(root, join(root, "existing"), "junction");
  await expect(openWorkspace(root, "existing", true)).rejects.toMatchObject({ code: "EEXIST" });
  await expect(openWorkspace(root, "file", false)).rejects.toThrow("不是目录");
  await expect(openWorkspace(root, parse(root).root, false)).rejects.toThrow("根目录");
  await expect(openWorkspace(root, "alias", false)).rejects.toThrow("敏感");
  await expect(openWorkspace(root, "alias/child", true)).rejects.toThrow("敏感");
  await expect(stat(join(sensitive, "child"))).rejects.toMatchObject({ code: "ENOENT" });
});
