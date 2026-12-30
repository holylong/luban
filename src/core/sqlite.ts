import { createRequire } from "node:module";

/** Load SQLite lazily; only its experimental warning would disrupt the TUI. */
export function loadSqlite(): typeof import("node:sqlite") | undefined {
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === "string" ? warning : warning.message;
    if (rest[0] === "ExperimentalWarning" && text.includes("SQLite")) return;
    Reflect.apply(original, process, [warning, ...rest]);
  }) as typeof process.emitWarning;
  try {
    return createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  } catch {
    // Node 20 and 21 predate node:sqlite, which `engines` still allows.
    return undefined;
  } finally {
    process.emitWarning = original;
  }
}
