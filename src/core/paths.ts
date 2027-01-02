import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** Whether an already-resolved path stays inside the workspace root. */
export function isInside(workspace: string, target: string): boolean {
  const rel = relative(resolve(workspace), resolve(target));
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/** Check both the requested name and its real destination, including parents. */
export function sensitivePath(path: string): boolean {
  const parts = path.replaceAll("\\", "/").toLowerCase().split("/").map(part => part.split(":")[0]!.replace(/[ .]+$/u, ""));
  return parts.some((part, i) => {
    if (/^(?:\.ssh|\.aws|\.gnupg|\.kube|\.azure|\.docker|\.git|\.codex|\.probe|\.deploy|\.kev|\.run|\.smoke|config\.exp\.json|\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.env(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|(?:provider-auth|auth|account|credentials|secrets?)\.json|relay\.env|.*\.(?:pem|key|p12|pfx|jks|heapsnapshot)|(?:.*-export-|(?:codex-)?session-).*\.md)$/u.test(part)) return true;
    if (part === "relay-keys") return true;
    return (part === ".luban" || part === ".dagent") && !["computer", "skills", "conflicts", "render"].includes(parts[i + 1] ?? "");
  });
}

function assertOrdinary(path: string): void {
  if (sensitivePath(path)) throw new Error("sensitive file blocked; use a sanitized copy instead");
}

/** Resolve the nearest existing ancestor, rejecting dangling links even for creates. */
async function canonicalTarget(target: string): Promise<string> {
  let probe = target;
  for (;;) {
    try {
      const actual = await realpath(probe);
      if (probe === target) {
        const info = await lstat(actual);
        if (!info.isDirectory() && (!info.isFile() || info.nlink > 1)) throw new Error("special or hard-linked file blocked");
      }
      return resolve(actual, relative(probe, target));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const info = await lstat(probe).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (info?.isSymbolicLink()) throw new Error(`unresolved symlink path: ${target}`);
      const parent = resolve(probe, "..");
      if (parent === probe) throw error;
      probe = parent;
    }
  }
}

export async function resolveInside(workspace: string, input: string): Promise<string> {
  const root = resolve(workspace);
  const target = resolve(root, input || ".");
  if (!isInside(root, target)) throw new Error(`path escapes workspace: ${input}`);
  assertOrdinary(relative(root, target));
  const canonicalRoot = await realpath(root);
  const canonical = await canonicalTarget(target);
  if (!isInside(canonicalRoot, canonical)) throw new Error(`symlink escapes workspace: ${input}`);
  assertOrdinary(relative(canonicalRoot, canonical));
  return target;
}

/** Outside paths require both an opt-in and a one-call grant for the real file. */
export async function outsideTarget(workspace: string, input: string, allowOutsideWorkspace: boolean): Promise<string | undefined> {
  const target = resolve(workspace, input);
  if (isInside(workspace, target)) return undefined;
  if (!allowOutsideWorkspace) {
    throw new Error(`path escapes workspace: ${input} (outside file review requires sandbox.ask_outside_workspace in personal config; see /permissions or Desktop「默认设置」)`);
  }
  assertOrdinary(target);
  const canonical = await canonicalTarget(target);
  assertOrdinary(canonical);
  return canonical;
}

export function pathResolver(workspace: string, allowOutsideWorkspace = false) {
  return async (input: string, confirmedOutsidePath?: string): Promise<string> => {
    const external = await outsideTarget(workspace, input, allowOutsideWorkspace);
    if (external) {
      if (confirmedOutsidePath !== external) throw new Error("outside path requires explicit confirmation");
      return external;
    }
    return resolveInside(workspace, input);
  };
}
