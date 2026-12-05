/**
 * A rebuilt window starts from an empty React tree: the backend keeps running,
 * but the column the operator was reading is renderer state, so a crash used to
 * look like the conversation had been deleted. What is actually needed to put
 * it back is tiny — the project, the run and the saved session — so the window
 * records them under the workspace that produced them and the next renderer
 * reopens the same run instead of the welcome screen.
 */
export interface ResumeEntry {
  jobId?: string;
  sessionId?: string;
  /** Ordering only: the newest entries survive when the map is trimmed. */
  at: number;
}

export type ResumeMap = Record<string, ResumeEntry>;

export const DESKTOP_RESUME_KEY = "luban.desktop.resume";
/** Workspaces opened in a lifetime, not windows: a dozen is plenty to resume from. */
export const MAX_RESUME_PROJECTS = 12;

type ResumeStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function storage(): ResumeStorage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; }
  catch { return undefined; }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function parseResumeMap(raw: string | null | undefined): ResumeMap {
  if (!raw) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return {}; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const map: ResumeMap = {};
  for (const [project, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!project || !value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    const jobId = text(entry.jobId);
    const sessionId = text(entry.sessionId);
    if (!jobId && !sessionId) continue;
    map[project] = { ...(jobId ? { jobId } : {}), ...(sessionId ? { sessionId } : {}), at: Number.isFinite(entry.at) ? Number(entry.at) : 0 };
  }
  return map;
}

export function serializeResumeMap(map: ResumeMap): string {
  const newest = Object.entries(map)
    .sort((left, right) => right[1].at - left[1].at)
    .slice(0, MAX_RESUME_PROJECTS);
  return JSON.stringify(Object.fromEntries(newest));
}

export function loadResume(project: string, target: ResumeStorage | undefined = storage()): ResumeEntry | undefined {
  if (!project) return undefined;
  try { return parseResumeMap(target?.getItem(DESKTOP_RESUME_KEY))[project]; }
  catch { return undefined; }
}

export function saveResume(project: string, entry: { jobId?: string; sessionId?: string }, target: ResumeStorage | undefined = storage()): void {
  if (!project) return;
  try {
    const map = parseResumeMap(target?.getItem(DESKTOP_RESUME_KEY));
    const jobId = text(entry.jobId);
    const sessionId = text(entry.sessionId);
    if (!jobId && !sessionId) { delete map[project]; }
    else map[project] = { ...(jobId ? { jobId } : {}), ...(sessionId ? { sessionId } : {}), at: Date.now() };
    target?.setItem(DESKTOP_RESUME_KEY, serializeResumeMap(map));
  } catch { /* storage is a convenience: a blocked one must not block restore of a live window */ }
}

export function clearResume(project: string, target: ResumeStorage | undefined = storage()): void {
  if (!project) return;
  try {
    const map = parseResumeMap(target?.getItem(DESKTOP_RESUME_KEY));
    if (!(project in map)) return;
    delete map[project];
    target?.setItem(DESKTOP_RESUME_KEY, serializeResumeMap(map));
  } catch { /* nothing to clear if storage refuses */ }
}

/**
 * The instruction box is edited over minutes; losing it to a rebuild is the
 * same complaint as losing the transcript. One key per workspace, so two open
 * windows never fight over the same draft.
 */
function draftKey(project: string): string { return `luban.desktop.draft:${project}`; }

export function readDraft(project: string, target: ResumeStorage | undefined = storage()): string {
  if (!project) return "";
  try { return target?.getItem(draftKey(project)) ?? ""; }
  catch { return ""; }
}

export function writeDraft(project: string, value: string, target: ResumeStorage | undefined = storage()): void {
  if (!project) return;
  try {
    if (value) target?.setItem(draftKey(project), value);
    else target?.removeItem(draftKey(project));
  } catch { /* a full or blocked store must not break typing */ }
}
