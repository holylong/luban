/**
 * luban's own version, for the update check.
 *
 * The Electron folder exists only to load `main.cjs`, so its package.json
 * carries `{name, main}` and — in any build packaged before 2.10.8 — no
 * `version` at all. Electron then answers `app.getVersion()` with "0.0", and
 * the update check ends up comparing luban against a version that is not
 * luban's: the installed 2.10.6 desktop reported 0.0, so a skipped 2.9.6 looked
 * newer than the running app and the menu claimed there was no installer while
 * GitHub already carried 2.10.6.
 *
 * The bundled CLI's package.json is the only file that knows the truth, so read
 * that and keep Electron's answer strictly as a last resort.
 */
const { readFileSync } = require("node:fs");

// A version the updater can compare. Electron answers "0.0" when its manifest
// has no version at all, and that must never be weighed against a release.
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/u;

/**
 * The first valid `MAJOR.MINOR.PATCH` found among `files`, or "" when none of
 * them parses. Missing files, half-written JSON and older manifests without a
 * version all fall through to the next candidate instead of throwing.
 *
 * @param {string[]} files
 * @returns {string}
 */
function bundledVersion(files) {
  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      const version = typeof parsed?.version === "string" ? parsed.version.trim() : "";
      if (VERSION.test(version)) return version;
    } catch { /* not there, not JSON, no permission: try the next candidate */ }
  }
  return "";
}

module.exports = { bundledVersion };
