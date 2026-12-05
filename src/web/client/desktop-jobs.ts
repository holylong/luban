import type { MeshJob } from "./types";

/**
 * The SSE `job` frame is the whole mesh event (`{ type: "job", job }`), exactly
 * like the `chat` frame the clients already unwrap. Reading it as the record
 * itself stored a wrapper with no `id` and no `logs` — and because the guard was
 * `next.id === selectedRef.current`, it only fired while nothing was selected
 * (`undefined === undefined`). The task panel then rendered
 * `logs.slice(-30)` and took the whole workbench down with
 * "Cannot read properties of undefined (reading 'slice')".
 *
 * A bare record is still accepted: that is what a peer or an older frame hands
 * over, and rejecting it would silently stop live job updates. Anything without
 * an id is refused here, before it can reach the store.
 */
export function jobFromFrame(frame: unknown): MeshJob | undefined {
  if (!frame || typeof frame !== "object") return undefined;
  const wrapper = frame as { job?: unknown };
  const candidate = (wrapper.job && typeof wrapper.job === "object" ? wrapper.job : frame) as Partial<MeshJob> & { id?: unknown };
  if (typeof candidate.id !== "string" || !candidate.id) return undefined;
  return candidate as MeshJob;
}
