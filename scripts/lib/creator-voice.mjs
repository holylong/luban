import { cpSync } from "node:fs";
import { join } from "node:path";

/** The Electron app lives beside the CLI runtime. Bundle the current native
 * binary only in Creator, keeping CLI and workbench installs independent. */
export function copyCreatorVoice(root, destination) {
  const platform = process.platform === "win32" ? "win" : process.platform;
  for (const name of ["sherpa-onnx-node", "sherpa-onnx-" + platform + "-" + process.arch, "ws"]) {
    cpSync(join(root, "node_modules", name), join(destination, "node_modules", name), { recursive: true });
  }
}
