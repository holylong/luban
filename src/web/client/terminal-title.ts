import { folderLabel } from "./desktop-tree";

/** Display hints only: a program can set its own title, never use it for a cd. */
export interface TerminalTitle { cwd?: string; program?: string }

const absolute = /^(?:[\\/]|[a-z]:[\\/]|~(?:\/|$))/iu;
const unsafe = /[\p{Cc}\p{Bidi_Control}]/u;

/** OSC 0/2: bash commonly sends `user@host: ~/project`; apps may send a name. */
export function terminalTitle(value: string): TerminalTitle {
  if (value.length > 4096 || unsafe.test(value)) return {};
  const text = value.trim().replace(/^[^\s@:]+@[^\s:]+:\s*/u, "");
  if (absolute.test(text)) return { cwd: text };
  // Don't copy a program's arguments into the tab or its tooltip.
  const program = text.split(/\s+/u, 1)[0]!;
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_.+-]{0,63}$/u.test(program)
    || /^(?:ba|da|fi|k|z)?sh$|^(?:cmd|powershell|pwsh)(?:\.exe)?$/iu.test(program)) return {};
  return { program };
}

/** OSC 7 reports a file URI, including percent-encoded spaces and non-ASCII names. */
export function terminalCwd(uri: string): string | undefined {
  if (uri.length > 16384 || !/^file:\/\//iu.test(uri)) return undefined;
  try {
    const path = decodeURIComponent(new URL(uri).pathname).replace(/^\/([a-z]:\/)/iu, "$1");
    return unsafe.test(path) ? undefined : path;
  } catch { return undefined; }
}

export function terminalLabel({ cwd, program }: TerminalTitle, workspace: string): { name: string; title: string } {
  // File-tree requests are workspace-relative; shell reports are already paths.
  let path = cwd || workspace;
  if (cwd && workspace && !absolute.test(cwd)) {
    const separator = workspace.includes("\\") ? "\\" : "/";
    path = workspace.replace(/[\\/]+$/u, "") + separator + cwd.replaceAll("/", separator);
  }
  const name = program || folderLabel(path) || path || "Shell";
  return { name, title: program && path ? `${program} — ${path}` : path || name };
}
