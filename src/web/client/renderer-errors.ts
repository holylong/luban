/**
 * The workbench is one React tree: an exception thrown while rendering any row
 * — a tool card, the plan panel, a saved session — unmounts all of it and
 * leaves an empty window with nothing but the native menu. Nobody could tell
 * afterwards what threw, because the renderer console is not attached to
 * anything in a packaged app.
 *
 * So keep the last few failures in the page (the desktop supervisor reads them
 * through HEALTH_DIAGNOSTIC) and hand them to the main process, whose log
 * survives the reload the recovery path performs.
 */
import type { DesktopBridge } from "./desktop-bridge";

export interface RendererErrorRecord {
  at: number;
  /** One line: what threw, with the message kept whole. */
  text: string;
  /** Best-effort stack, trimmed so a single report stays readable. */
  stack?: string;
}

/** Enough context to see a repeat, few enough to stay in one log line each. */
const MAX_ERRORS = 8;
const MAX_TEXT = 600;
const MAX_STACK = 2000;
const errors: RendererErrorRecord[] = [];

declare global {
  interface Window {
    /** Read by the desktop health probe after the workbench went blank. */
    __lubanRendererErrors?: RendererErrorRecord[];
    /** Present in the desktop shell only; typed here for the reporter. */
    lubanDesktop?: DesktopBridge;
  }
}

function trim(value: unknown, limit: number): string {
  const text = typeof value === "string" ? value : String(value ?? "");
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** The sentence to show and log for anything that was thrown. */
export function describeCause(cause: unknown): string {
  if (cause instanceof Error) return `${cause.name}: ${cause.message}`;
  if (typeof cause === "string") return cause;
  if (cause && typeof cause === "object" && "message" in cause) return String((cause as { message: unknown }).message);
  return String(cause ?? "unknown error");
}

function stackOf(cause: unknown): string | undefined {
  const stack = cause instanceof Error ? cause.stack : undefined;
  return stack ? trim(stack, MAX_STACK) : undefined;
}

/** Ship one record to the main process log; never throw from the reporter. */
function publish(record: RendererErrorRecord): void {
  try {
    void window.lubanDesktop?.reportRendererError?.(record);
  } catch { /* logging must never be the reason a render fails */ }
}

/**
 * Remember a renderer failure and report it. Returns the stored record so the
 * error boundary can show the same text it logged.
 */
export function recordRendererError(cause: unknown, extra?: { componentStack?: string }): RendererErrorRecord {
  const text = trim(describeCause(cause), MAX_TEXT);
  const stack = extra?.componentStack ? trim(extra.componentStack, MAX_STACK) : stackOf(cause);
  const record: RendererErrorRecord = { at: Date.now(), text, ...(stack ? { stack } : {}) };
  errors.unshift(record);
  if (errors.length > MAX_ERRORS) errors.length = MAX_ERRORS;
  if (typeof window !== "undefined") window.__lubanRendererErrors = errors.slice();
  publish(record);
  return record;
}

/** Newest-first copy, for tests and for the crash panel. */
export function rendererErrors(): RendererErrorRecord[] {
  return errors.slice();
}

/** Forget what this page already reported (the boundary retry starts clean). */
export function clearRendererErrors(): void {
  errors.length = 0;
  if (typeof window !== "undefined") window.__lubanRendererErrors = [];
}

let installed = false;

/**
 * Catch what React cannot: errors thrown by a promise, or by code that ran
 * outside a render (an interval, a stream frame, an IPC reply). These do not
 * unmount the tree, but they are the ones that leave the window half dead, and
 * they were invisible before.
 */
export function installRendererErrorReporting(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("error", event => {
    // A resource (script/img) load failure has no Error object; skip those.
    if (event.error || event.message) recordRendererError(event.error ?? event.message);
  });
  window.addEventListener("unhandledrejection", event => {
    recordRendererError(event.reason);
  });
}
