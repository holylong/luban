import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const { bundledVersion } = createRequire(import.meta.url)("../../apps/desktop/app-version.cjs");

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "luban-app-version-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** Write one candidate manifest and hand back its path. */
function manifest(name: string, body: unknown): string {
  const file = join(root, name);
  writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  return file;
}

describe("desktop bundle version", () => {
  it("reads luban's version from the bundled CLI manifest", () => {
    expect(bundledVersion([manifest("package.json", { name: "luban", version: "2.10.7" })])).toBe("2.10.7");
  });

  it("skips a manifest with no version — the Electron folder's own package.json", () => {
    // `apps/desktop/package.json` is `{name, private, main}`, which is what makes
    // `app.getVersion()` answer "0.0" in an installed app; the fix takes the
    // version from the bundled CLI instead, so this file must be skipped.
    const electron = manifest("desktop.json", { name: "luban-desktop", private: true, main: "main.cjs" });
    const cli = manifest("cli.json", { version: "2.10.7" });
    expect(bundledVersion([electron, cli])).toBe("2.10.7");
  });

  it("skips Electron's 0.0 rather than comparing a release against it", () => {
    const zero = manifest("zero.json", { version: "0.0" });
    expect(bundledVersion([zero])).toBe("");
  });

  it("survives missing files and half-written JSON", () => {
    const partial = manifest("partial.json", '{"version": "2.10.');
    const cli = manifest("cli.json", { version: "2.10.7" });
    expect(bundledVersion([join(root, "nope.json"), partial, cli])).toBe("2.10.7");
    expect(bundledVersion([join(root, "nope.json"), partial])).toBe("");
  });

  it("trims whitespace and ignores a non-string version", () => {
    expect(bundledVersion([manifest("a.json", { version: " 2.10.7 " })])).toBe("2.10.7");
    expect(bundledVersion([manifest("b.json", { version: 2.1 })])).toBe("");
  });
});
