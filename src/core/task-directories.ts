import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { isInside, sensitivePath } from "./paths.js";
import { assessShellCommand, canReviewOutsideShell } from "./sandbox.js";
import type { LubanConfig, TaskDirectory } from "./types.js";

/** Only an explicit, literal directory change can anchor a command grant.
 * Reassess the rest with that directory as the workspace. A command merely
 * mentioning a trusted path must never lend trust to its other operands. */
async function commandDirectory(command: string, config: LubanConfig): Promise<string | undefined> {
  const { workspace, sandbox } = config;
  if (process.platform === "win32" || !sandbox || !canReviewOutsideShell(sandbox)) return;
  const match = /^cd[ \t]+(?:--[ \t]+)?(?:(["'])([\p{L}\p{N}_./ +@-]+)\1|([\p{L}\p{N}_./+@-]+))[ \t]*&&[ \t]*([^\r\n]+)$/u.exec(command.trim());
  if (!match) return;
  const [, , quoted, bare, rest] = match;
  const input = quoted ?? bare;
  if (!/^(?:\/|\.\.\/)/u.test(input)) return;
  // No shell expansion, chained changes of directory, or parent traversal
  // after cd. Fall back to exact review for anything more complicated.
  if (!/^[\p{L}\p{N}_./+@-]+(?:[ \t]+[\p{L}\p{N}_./+@=,:-]+)*$/u.test(rest)
    || /(?:^|[\s/=,:])\.\.(?:$|[\s/,:])/u.test(rest)) return;
  if (input.split("/").slice(1).includes("..")) return;
  const path = resolve(workspace, input);
  if (isInside(workspace, path) || await realpath(path) !== path) return;
  // Include the cd in the reassessment so even tools accepting API routes
  // cannot mask an additional absolute file operand.
  if (assessShellCommand(`cd . && ${rest}`, path, sandbox)) return;
  return path;
}

/** Owned by one interactive Desktop run. No file, session or project setting
 * can populate this list. File paths come from outsideTarget (real paths),
 * and the tools still verify the exact grant immediately before execution. */
export class TaskDirectories {
  private readonly grants: TaskDirectory[] = [];

  async candidate(config: LubanConfig, tool: string, file?: string, command?: string): Promise<TaskDirectory | undefined> {
    if (config.permissionMode !== "allow" || config.sandbox?.mode !== "soft") return;
    try {
      let path: string, access: TaskDirectory["access"];
      if (file && config.sandbox.allowOutsideWorkspace) {
        access = tool === "write_file" || tool === "edit_file" ? "write" : "read";
        path = tool === "list_dir" ? file : dirname(file);
      } else if (command && tool === "bash") {
        const directory = await commandDirectory(command, config);
        if (!directory) return;
        path = directory;
        access = "shell";
      } else return;
      // Do not propose broad system roots, a home or an ancestor of the
      // workspace. The label must be an ordinary existing directory.
      if (dirname(dirname(path)) === dirname(path) || isInside(path, config.workspace) || isInside(path, homedir())
        || isInside(path, config.home) || isInside(config.home, path) || sensitivePath(path)
        || /[\p{Cc}\p{Cf}]/u.test(path) || /^\/(?:etc|usr|bin|sbin|boot|dev|sys|proc|run|root)(?:\/|$)/u.test(path)
        || !(await stat(path)).isDirectory()) return;
      return { path, access };
    } catch { return; } // Missing or ambiguous destination: retain the one-call prompt.
  }

  allows(next: TaskDirectory): boolean {
    return this.grants.some(grant => grant.access === next.access && (grant.access === "shell"
      ? grant.path === next.path : isInside(grant.path, next.path)));
  }

  remember(directory: TaskDirectory): void { this.grants.push(directory); }
  clear(): void { this.grants.length = 0; }
}
