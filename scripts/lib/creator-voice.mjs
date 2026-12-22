import { cpSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Check the exact copies we bundle, not a parent node_modules that Node might resolve.
 * @param {string} root
 * @param {{ packages: Record<string, {version?: string}> }} [lock]
 */
export function checkCreatorVoice(root, lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"))) {
  const platform = process.platform === "win32" ? "win" : process.platform;
  const names = ["sherpa-onnx-node", `sherpa-onnx-${platform}-${process.arch}`, "ws"];
  const problems = [];
  for (const name of names) {
    const expected = lock.packages[`node_modules/${name}`]?.version;
    if (!expected) throw new Error(`Creator voice dependency ${name} is missing from package-lock.json`);
    const manifest = join(root, "node_modules", name, "package.json");
    const installed = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).version : undefined;
    if (!installed) problems.push(`${name}@${expected} (missing)`);
    else if (installed !== expected) problems.push(`${name}@${expected} (found ${installed})`);
  }
  if (problems.length) {
    throw new Error(`Creator voice dependencies: ${problems.join(", ")}. Run npm ci --include=dev --include=optional before packaging.`);
  }
  return names;
}

/** The Electron app lives beside the CLI runtime. Bundle the current native
 * binary in Creator and Soul, keeping CLI and workbench installs independent.
 * @param {string} root
 * @param {string} destination
 */
export function copyCreatorVoice(root, destination) {
  for (const name of checkCreatorVoice(root)) {
    cpSync(join(root, "node_modules", name), join(destination, "node_modules", name), { recursive: true });
  }
}
