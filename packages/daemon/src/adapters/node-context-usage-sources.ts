import Database from "better-sqlite3";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, unlinkSync } from "node:fs";
import type { ContextUsageSources, CodexTokenCountEvent, SidecarRaw } from "../domain/context-usage-sources.js";
import type { ContextUsageStoreOpts } from "../domain/context-usage-store.js";
import { resolveCodexDbPaths } from "../domain/codex-thread-id.js";
import { nodeCodexDbFiles } from "./sqlite-codex-thread-log-store.js";
import { contextUsageDirectory, legacyContextUsageDirectory, telemetrySidecarPath } from "../domain/telemetry-state-paths.js";
import type { SessionName } from "../domain/session-name.js";
import { timeTextOf } from "../domain/time-values.js";

/** Filesystem and read-only Codex state sources for context observations. */
export class NodeContextUsageSources implements ContextUsageSources {
  private readonly codexHomeDir: string | null;
  private readonly stateDir: string;
  private readonly codexHome: string | undefined;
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
    const paths = codexHome ? resolveCodexDbPaths("", "state", nodeCodexDbFiles, codexHome) : this.resolveCodexStateDbPaths();
    for (const dbPath of paths) {
      try {
        const codexDb = new Database(dbPath, { readonly: true });
        try {
          const row = codexDb.prepare("SELECT id, rollout_path FROM threads WHERE id = ? LIMIT 1").get(threadId) as { id: string; rollout_path: string } | undefined;
          if (row?.rollout_path) return { rolloutPath: row.rollout_path };
        } finally { codexDb.close(); }
      } catch { continue; }
    }
    return null;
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
