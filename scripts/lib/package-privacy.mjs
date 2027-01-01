import { readdirSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

// Apply the same filename policy to npm's actual pack list and native staging
// trees (including optional plugins, Electron shells and their dependencies).
const privateNames = new Set([
  ".git", ".luban", ".dagent", ".probe", ".run", ".smoke", ".deploy", ".kev", ".ssh", ".aws", ".codex",
  ".npmrc", ".netrc", ".git-credentials", "config.json", "config.exp.json", "provider-auth.json",
  "credentials.json", "auth.json", "account.json", "secrets.json", "relay.env", "local.properties",
  "voice-on-startup", "doubao.key.tmp", "id_rsa", "id_ed25519", ".ds_store", "thumbs.db",
]);
const privateExtension = /\.(?:heapsnapshot|heapprofile|cpuprofile|dmp|core|key|pem|p12|pfx|jks|keystore|log|jsonl|b64)$/u;
const transcript = /^(?:.*-export-|(?:codex-)?session-).*\.md$/u;

/** @param {string} path */
export function checkPackagePath(path) {
  for (const part of path.toLowerCase().split(/[\\/]/u)) {
    if (!part || part === "." || part === ".." || part.includes(":") || privateNames.has(part) ||
        /^\.env(?:\.|$)/u.test(part) || privateExtension.test(part) || transcript.test(part)) {
      throw new Error(`Private or invalid package path: ${JSON.stringify(path)}`);
    }
  }
}

/** Never follow a symlink into a developer's home. Framework and .bin links
 * are legitimate only when relative and contained in the staged payload.
 * @param {string} directory */
export function checkStagingTree(directory) {
  const root = realpathSync(directory);
  /** @param {string} dir */
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      const path = relative(root, file);
      checkPackagePath(path);
      if (entry.isDirectory()) visit(file);
      else if (entry.isSymbolicLink()) {
        const target = relative(root, realpathSync(file));
        if (isAbsolute(readlinkSync(file)) || isAbsolute(target) || target === ".." || target.startsWith(`..${sep}`)) {
          throw new Error(`External package link: ${JSON.stringify(path)}`);
        }
      } else if (!entry.isFile()) throw new Error(`Special package file: ${JSON.stringify(path)}`);
    }
  }
  visit(root);
}

// The only directory in package.json#files is dist. Do not allow a future
// blanket docs/** rule or an unrecognised extra file from the build machine.
const compiled = /^dist\/(?:(?:core(?:\/mesh)?|ui|web|evals)\/)?[\w-]+\.(?:js(?:\.map)?|d\.ts)$/u;
const web = /^dist\/web-ui\/(?:(?:index|creator|mobile)\.html|mobile-integrity\.json|sw\.js|manifest\.webmanifest|(?:creator-)?icon(?:-\d+)?\.(?:svg|ico|png)|assets\/[\w-]+\.(?:js|css))$/u;
const assets = /^dist\/(?:creator-computer\.exe|assets\/(?:luban-mascot\.png|skins\/(?:README\.md|[\w-]+\.png)))$/u;

/** @param {string[]} paths @param {string[]} files */
export function checkPackList(paths, files) {
  const allowed = new Set(["LICENSE", "package.json", ...files]);
  for (const file of files) {
    checkPackagePath(file);
    if (file !== "dist" && !/^[\w./-]+\.[\w-]+$/u.test(file)) throw new Error(`List individual files: ${file}`);
  }
  for (const path of paths) {
    checkPackagePath(path);
    if (!allowed.has(path) && !compiled.test(path) && !web.test(path) && !assets.test(path)) {
      throw new Error(`Unexpected npm package file: ${JSON.stringify(path)}`);
    }
  }
  for (const path of ["dist/cli.js", ...allowed]) {
    if (path !== "dist" && !paths.includes(path)) throw new Error(`Missing package file: ${path}. Run npm run build first.`);
  }
}
