import Database from "better-sqlite3";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, unlinkSync } from "node:fs";
import type { CodexThreadLook, ContextUsageSources, CodexTokenCountEvent, SidecarRaw } from "../domain/context-usage-sources.js";
import type { ContextUsageStoreOpts } from "../domain/context-usage-store.js";
import { resolveCodexDbPaths } from "../domain/codex-thread-id.js";
import { nodeCodexDbFiles } from "./sqlite-codex-thread-log-store.js";
import { contextUsageDirectory, legacyContextUsageDirectory, telemetrySidecarPath } from "../domain/telemetry-state-paths.js";
import type { SessionName } from "../domain/session-name.js";
import { timeTextOf } from "../domain/time-values.js";

/** The longest one look waits for a Codex state file that another process holds: the main thread stands still meanwhile. SQLite would wait five seconds. */
const STATE_WAIT_MS = 100;
/** Threads whose rollout is remembered. A daemon runs for weeks and a seat starts many threads. */
const ROLLOUTS_KEPT = 1_000;

/** What a database holds, as far as the metadata of its file and of its write-ahead log tells: a write changes one of them. */
function versionOf(dbPath: string): string {
  return [dbPath, `${dbPath}-wal`].map((path) => {
    const found = statSync(path, { bigint: true, throwIfNoEntry: false });
    return found ? [found.dev, found.ino, found.size, found.mtimeNs].join(":") : "none";
  }).join(" ");
}

/** Whether another connection holds the database, so that the same question may be answered later. */
const isHeld = (err: unknown): boolean => err instanceof Database.SqliteError && /^SQLITE_(?:BUSY|LOCKED)/.test(err.code);

/** Filesystem and read-only Codex state sources for context observations. */
export class NodeContextUsageSources implements ContextUsageSources {
  private readonly codexHomeDir: string | null;
  private readonly stateDir: string;
  private readonly codexHome: string | undefined;
  /** The rollout found for a thread, by state file and thread, and the version of the file that named it. */
  private readonly rollouts: Map<string, { readonly version: string; readonly rolloutPath: string }> = new Map();
  /** State files that gave no answer when last asked, most often because the wait ran out. None is waited for again until it has answered: seats share a file, and each would wait. */
  private readonly silent: Set<string> = new Set();
  constructor(opts: Omit<ContextUsageStoreOpts, "clock">) {
    this.stateDir = opts.stateDir;
    this.codexHome = opts.codexHome;
    try { this.codexHomeDir = opts.codexHomeDir ?? opts.host.homeDir(); }
    catch { this.codexHomeDir = null; }
  }
  getSidecarPath(sessionName: string): string {
    return telemetrySidecarPath(contextUsageDirectory(this.stateDir), sessionName);
  }
  invalidateOccupantSidecar(sessionName: SessionName): void {
    const path = this.getSidecarPath(sessionName);
    try { if (existsSync(path)) unlinkSync(path); } catch { /* best-effort; freshness remains the fallback */ }
  }
  readSidecar(sessionName: string): { ok: true; data: SidecarRaw } | { ok: false; reason: "missing_sidecar" | "parse_error" } {
    const canonical = this.readSidecarAt(this.getSidecarPath(sessionName));
    if (canonical.ok || canonical.reason !== "missing_sidecar") return canonical;
    return this.readSidecarAt(telemetrySidecarPath(legacyContextUsageDirectory(this.stateDir), sessionName));
  }
  private readSidecarAt(path: string): { ok: true; data: SidecarRaw } | { ok: false; reason: "missing_sidecar" | "parse_error" } {
    try {
      if (!existsSync(path)) return { ok: false, reason: "missing_sidecar" };
      const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && typeof (parsed as Record<string, unknown>)["sampled_at"] === "string") {
        const raw = parsed as SidecarRaw;
        return { ok: true, data: { ...raw, sampled_at: timeTextOf((parsed as Record<string, unknown>)["sampled_at"] as string) } };
      }
      return { ok: true, data: parsed as SidecarRaw };
    } catch { return { ok: false, reason: "parse_error" }; }
  }
  readCodexThread(threadId: string, codexHome?: string): { rolloutPath: string } | null {
    const { rolloutPath } = this.searchCodexThread(threadId, codexHome);
    return rolloutPath === null ? null : { rolloutPath };
  }
  lookForCodexThread(threadId: string, codexHome?: string): CodexThreadLook {
    const { rolloutPath, held } = this.searchCodexThread(threadId, codexHome);
    // A file that is held comes before the one that named a rollout, and may name another.
    if (held) return { kind: "held" };
    return rolloutPath === null ? { kind: "absent" } : { kind: "found", rolloutPath };
  }
  /** The first rollout a state file names for the thread, and whether a file asked before it was held. */
  private searchCodexThread(threadId: string, codexHome: string | undefined): { rolloutPath: string | null; held: boolean } {
    let held = false;
    const paths = codexHome ? resolveCodexDbPaths("", "state", nodeCodexDbFiles, codexHome) : this.resolveCodexStateDbPaths();
    for (const dbPath of paths) {
      try {
        const rolloutPath = this.rolloutIn(dbPath, threadId);
        if (rolloutPath) return { rolloutPath, held };
      } catch (err) {
        this.silent.add(dbPath);
        held ||= isHeld(err);
      }
    }
    return { rolloutPath: null, held };
  }
  /** The rollout this state file names for the thread. What it said before stands while the file is the same and the rollout is there. */
  private rolloutIn(dbPath: string, threadId: string): string | null {
    const key = JSON.stringify([dbPath, threadId]);
    const version = versionOf(dbPath);
    const known = this.rollouts.get(key);
    if (known?.version === version && existsSync(known.rolloutPath)) return known.rolloutPath;
    const codexDb = new Database(dbPath, { readonly: true, timeout: this.silent.has(dbPath) ? 0 : STATE_WAIT_MS });
    try {
      const row = codexDb.prepare("SELECT id, rollout_path FROM threads WHERE id = ? LIMIT 1").get(threadId) as { id: string; rollout_path: string } | undefined;
      this.silent.delete(dbPath);
      if (!row?.rollout_path) return null;
      const [oldest] = this.rollouts.keys();
      if (this.rollouts.size >= ROLLOUTS_KEPT && oldest !== undefined) this.rollouts.delete(oldest);
      this.rollouts.set(key, { version, rolloutPath: row.rollout_path });
      return row.rollout_path;
    } finally { codexDb.close(); }
  }
  resolveCodexStateDbPaths(): string[] {
    return this.codexHome || this.codexHomeDir ? resolveCodexDbPaths(this.codexHomeDir ?? "", "state", nodeCodexDbFiles, this.codexHome) : [];
  }
  readLatestCodexTokenCount(rolloutPath: string): CodexTokenCountEvent | null {
    let content: string;
    try { content = this.readTail(rolloutPath, 4_000_000); } catch { return null; }
    const lines = content.trimEnd().split("\n").reverse();
    for (const line of lines) {
      if (!line.includes('"token_count"')) continue;
      try {
        const parsed = JSON.parse(line) as CodexTokenCountEvent;
        if (parsed.payload?.type === "token_count") {
          if (parsed.payload.info == null && parsed.payload.rate_limits != null) continue;
          return typeof parsed.timestamp === "string" ? { ...parsed, timestamp: timeTextOf(parsed.timestamp) } : parsed;
        }
      } catch { continue; }
    }
    return null;
  }
  private readTail(path: string, maxBytes: number): string {
    const stat = statSync(path); const start = Math.max(0, stat.size - maxBytes); const length = stat.size - start;
    const fd = openSync(path, "r");
    try { const buffer = Buffer.alloc(length); readSync(fd, buffer, 0, length, start); return buffer.toString("utf-8"); }
    finally { closeSync(fd); }
  }
}
