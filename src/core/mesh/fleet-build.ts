import { spawn } from "node:child_process";
import { terminateProcessTree } from "../process-tree.js";
import { assessShellCommand, resolveSandboxBackend, wrapWithBackend } from "../sandbox.js";
import type { SandboxSettings } from "../types.js";

/** B fixes this command before opening its window. Project code is executable
 * input: a reduced environment and an isolated copy are NOT a security sandbox. */
export async function fleetBuild(root: string, command: string, sandbox: SandboxSettings, signal: AbortSignal) {
  const blocked = assessShellCommand(command, root, sandbox);
  if (blocked) throw new Error(blocked);
  if (sandbox.backend !== "none" && resolveSandboxBackend(sandbox) === "none") throw new Error("配置的沙箱后端不可用");
  const win = process.platform === "win32";
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "LANG", "TMPDIR", "TEMP", "TMP", "SystemRoot", "ComSpec", "PATHEXT", "USERPROFILE", "JAVA_HOME", "SDKROOT"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const shell = win ? process.env.ComSpec || "cmd.exe" : "/bin/bash";
  const args = win ? ["/d", "/s", "/c", command] : ["--noprofile", "--norc", "-o", "pipefail", "-c", command];
  const wrapped = wrapWithBackend(shell, args, root, sandbox);
  signal.throwIfAborted();
  return new Promise<{ code: number; log: string }>((resolve, reject) => {
    const child = spawn(wrapped.executable, wrapped.args, {
      cwd: root, detached: !win, windowsHide: true, env, stdio: ["ignore", "pipe", "pipe"],
    });
    // Keep only a local tail. Never return process output or environment to A.
    let tail = Buffer.alloc(0);
    const capture = (chunk: Buffer) => { tail = Buffer.concat([tail, chunk]).subarray(-8192); };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    const abort = () => terminateProcessTree(child);
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", reject);
    child.once("close", code => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) return reject(signal.reason);
      const log = tail.toString("utf8").replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, "");
      resolve({ code: code ?? -1, log });
    });
  });
}
