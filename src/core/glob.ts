import type fgType from "fast-glob";
import { resolveInside, sensitivePath } from "./paths.js";

type GlobOptions = NonNullable<Parameters<typeof fgType>[1]>;

/**
 * fast-glob brings a directory walker, a matcher and a brace expander — about
 * a hundred module files that a cold start does not need until something
 * actually looks for files. Each Windows open pays for the antivirus filter, so
 * the import is deferred instead of being paid on every `luban` launch.
 */
export async function globFiles(pattern: string | string[], options: GlobOptions = {}): Promise<string[]> {
  const { default: fg } = await import("fast-glob");
  return fg(pattern, options);
}

/** Validate expanded static roots before traversal, not just matches afterwards. */
export async function workspaceGlob(pattern: string, options: GlobOptions & { cwd: string }): Promise<string[]> {
  const { default: fg } = await import("fast-glob");
  const scoped = { ...options, followSymbolicLinks: false, absolute: false };
  for (const task of fg.generateTasks(pattern, scoped)) {
    await resolveInside(options.cwd, task.base);
    for (const item of task.positive) {
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(item) || /^(?:[\\/]|[a-z]:)/iu.test(item)) throw new Error("glob escapes workspace");
    }
  }
  return (await fg(pattern, scoped)).filter(file => !sensitivePath(file));
}
