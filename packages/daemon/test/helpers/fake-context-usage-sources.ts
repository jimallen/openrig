import type { CodexTokenCountEvent, ContextUsageSources, SidecarRaw } from "../../src/domain/context-usage-sources.js";
import type { SessionName } from "../../src/domain/session-name.js";

/** An in-memory source with explicit canonical/legacy and unreadable controls. */
export class FakeContextUsageSources implements ContextUsageSources {
  private readonly canonical: Map<string, string | null> = new Map();
  private readonly legacy: Map<string, string> = new Map();
  private readonly threads: Map<string, { rolloutPath: string; lines: string }> = new Map();
  private codexUnreadable = false;
  corruptCodex(): void { this.codexUnreadable = true; }
  putCanonical(session: string, text: string): void { this.canonical.set(session, text); }
  putLegacy(session: string, text: string): void { this.legacy.set(session, text); }
  blockCanonical(session: string): void { this.canonical.set(session, null); }
  putCodex(thread: string, lines: string): void { this.threads.set(thread, { rolloutPath: `fixture:${thread}`, lines }); }
  getSidecarPath(session: string): string { return `fixture:${session}`; }
  readSidecar(session: string): { ok: true; data: SidecarRaw } | { ok: false; reason: "missing_sidecar" | "parse_error" } {
    const data = this.canonical.has(session) ? this.canonical.get(session) : this.legacy.get(session);
    if (data === undefined) return { ok: false, reason: "missing_sidecar" };
    if (data === null) return { ok: false, reason: "parse_error" };
    try { return { ok: true, data: JSON.parse(data) as SidecarRaw }; } catch { return { ok: false, reason: "parse_error" }; }
  }
  invalidateOccupantSidecar(session: SessionName): void { if (this.canonical.get(session) !== null) this.canonical.delete(session); }
  readCodexThread(thread: string): { rolloutPath: string } | null {
    if (this.codexUnreadable) return null;
    const row = this.threads.get(thread); return row ? { rolloutPath: row.rolloutPath } : null;
  }
  readLatestCodexTokenCount(path: string): CodexTokenCountEvent | null {
    const row = [...this.threads.values()].find((item) => item.rolloutPath === path);
    if (!row) return null;
    for (const line of row.lines.trimEnd().split("\n").reverse()) {
      if (!line.includes('"token_count"')) continue;
      try {
        const event = JSON.parse(line) as CodexTokenCountEvent;
        if (event.payload?.type === "token_count") {
          if (event.payload.info == null && event.payload.rate_limits != null) continue;
          return event;
        }
      } catch { continue; }
    }
    return null;
  }
}
