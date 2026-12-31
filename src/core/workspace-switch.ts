import { constants } from "node:fs";
import { access, mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import { sensitivePath } from "./paths.js";

/** Only explicit local CLI/TUI input reaches here, never a tool or a remote
 * request. Relative paths belong to the displayed workspace, not the launcher. */
export async function openWorkspace(base: string, input: string, create: boolean): Promise<string> {
  if (!input.trim() || /[\u0000-\u001f]/u.test(input)) throw new Error("请指定一个工作区目录");
  const path = resolve(base, input === "~" || input.startsWith("~/") ? join(homedir(), input.slice(1)) : input);
  const root = create ? join(await realpath(dirname(path)), basename(path)) : await realpath(path);
  if (parse(root).root === root || sensitivePath(path) || sensitivePath(root)) throw new Error("不能把文件系统根目录或敏感目录作为工作区");
  // Never adopt an existing tree (including a symlink) or silently create
  // a chain of misspelled parent directories.
  if (create) await mkdir(root, { mode: 0o700 });
  if (!(await stat(root)).isDirectory()) throw new Error(`不是目录：${root}`);
  await access(root, constants.R_OK | constants.X_OK);
  return root;
}

export function workspaceArgument(argument: string) {
  const create = /^--create(?:\s|$)/u.test(argument);
  const value = create ? argument.slice("--create".length).trim() : argument;
  const path = value.replace(/^(["'])(.*)\1$/u, "$2");
  if (!path || value.startsWith("--")) throw new Error("用法：/workspace [--create] <目录>");
  return { path, create };
}

/** Ink returns this to the CLI, which owns the workspace-bound servers. */
export class WorkspaceSwitch {
  constructor(readonly workspace: string) {}
}
