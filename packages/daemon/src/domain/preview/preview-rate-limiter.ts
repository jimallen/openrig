import type { SessionName } from "../session-name.js";
import type { MonotonicClock } from "../monotonic-clock.js";
// Preview Terminal v0 (PL-018) — per-session rate limiter for /preview.
//
// Live preview polling could hammer tmux if every operator + every
// pinned pane fires an unthrottled `tmux capture-pane`. This in-memory
// cache returns the last captured payload for any subsequent request
// inside the rate-limit window.
//
// Default window: 1 second per session. UI poll defaults to 3 seconds
// (`ui.preview.refresh_interval_seconds`), so collisions only happen
// when multiple panes pin the same seat or the operator manually
// refreshes faster — which is exactly when caching is the right move.
//
// MVP single-host context: one daemon process; no shared state across
// hosts. Map is per-process.

export interface CachedCapture<T> {
  readonly payload: T;
}

interface CacheEntry<T> {
  readonly payload: T;
  readonly capturedAtMs: number; // private monotonic ms — never exposed
}

export class PreviewRateLimiter<T> {
  private readonly windowMs: number;
  private readonly clock: MonotonicClock;
  private readonly cache: Map<string, CacheEntry<T>> = new Map();

  constructor(
    windowMs: number,
    clock: MonotonicClock,
  ) {
    this.windowMs = windowMs;
    this.clock = clock;
  }

  /**
   * Returns the cached payload for `sessionName` if it was captured
   * within the rate-limit window; otherwise null. Caller is expected
   * to take a fresh capture and write back via `set` on null.
   */
  get(sessionName: string): CachedCapture<T> | null {
    const cached = this.cache.get(sessionName);
    if (!cached) return null;
    if (this.clock.nowMs() - cached.capturedAtMs > this.windowMs) return null;
    return { payload: cached.payload };
  }

  set(sessionName: string, payload: T): CachedCapture<T> {
    this.cache.set(sessionName, { payload, capturedAtMs: this.clock.nowMs() });
    return { payload };
  }

  /** Clear cache entry for a session (e.g., on session teardown). */
  clear(sessionName: SessionName): void {
    this.cache.delete(sessionName);
  }
}
