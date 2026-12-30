import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkPackList } from "./lib/package-privacy.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
// npm's files rules are not .gitignore rules. Ask npm itself, without running
// this prepack hook recursively or publishing anything.
const npm = process.env.npm_execpath;
const args = ["pack", "--dry-run", "--json", "--offline", "--ignore-scripts"];
const raw = execFileSync(npm ? process.execPath : "npm", npm ? [npm, ...args] : args, { cwd: root, encoding: "utf8" });
/** @type {Array<{name: string, version: string, files: Array<{path: string}>}>} */
const [pkg] = JSON.parse(raw);
checkPackList(pkg.files.map(({ path }) => path), manifest.files);
console.error(`Checked ${pkg.files.length} files for ${pkg.name}@${pkg.version}.`);
