/**
 * Deduplication for identical `render_html` calls.
 *
 * Headless Chrome needs 15–19 s per render and the pixel dump costs thousands of
 * prompt tokens, yet the benchmark run rendered one unchanged HTML file four
 * times in a row: four byte-identical PNGs, ~66 s of wall clock, nothing learned.
 * A prompt rule ("do not rerender unchanged output") is only advice; this makes
 * the second identical request structurally impossible to spend time on.
 *
 * The identity of a render is the request plus a digest of the file's bytes:
 * pixels depend on content, not on when the file was touched, so a no-op
 * rewrite stays a cache hit while any real edit re-arms it. URLs are never keyed
 * by identity — a remote page can change without anything local noticing.
 */
export interface RenderRequest {
  /** Absolute file path or http(s) URL. */
  target: string;
  width: number;
  height: number;
  settleMs: number;
  probe?: string;
}

export type FileDigest = string;

/** Stable key: same target, viewport, settle time, probe and file state. */
export function renderCacheKey(request: RenderRequest, digest?: FileDigest): string {
  // A URL can change without anything local noticing, so it never carries a
  // file identity even if a caller passes one.
  const state = digest && !/^https?:\/\//iu.test(request.target) ? digest : "unversioned";
  return [request.target, request.width, request.height, request.settleMs, request.probe ?? "", state].join("\u0000");
}

/**
 * Small LRU of rendered payloads. Bounded because one long session can render
 * many pages and the payloads are the full pixel summary, not a few bytes.
 */
export class RenderCache {
  private readonly entries = new Map<string, string>();
  constructor(private readonly limit = 8) {}

  get(key: string): string | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    // Refresh recency so a page re-rendered after other work stays cached.
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, payload: string): void {
    this.entries.delete(key);
    this.entries.set(key, payload);
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}
