import type { ContextUsageSources, CodexTokenCountEvent, SidecarRaw } from "./context-usage-sources.js";
import type { ContextUsageSamples } from "./context-usage-samples.js";
import type Database from "better-sqlite3";
import type { HostEnvironment } from "./host-environment.js";
import type { ContextUsage, ContextUnknownReason } from "./types.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";
import { nodeId as mintNodeId, type NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";

/** Freshness threshold: samples older than this are considered stale for compact displays. */
export const FRESHNESS_THRESHOLD_MS = 600_000; // 10 minutes per PM spec

export interface ContextUsageStoreOpts {
  healthSamples?: ContextUsageSamples;
  /** The host, for the home the Codex logs are read under when `codexHomeDir` is not given. */
  host: Pick<HostEnvironment, "homeDir">;
  stateDir: string;
  codexHomeDir?: string | null;
  /** Explicit CODEX_HOME. codexHomeDir above is the legacy OS-home input. */
  codexHome?: string;
  // GHOST-STAGE (c-id): resolve the LIVE occupant's boot time (atom-B tenure) for a node, so a
  // reading sampled BEFORE the current occupant booted (a prior generation) is rejected instead of
  // driving the threshold. null = UNKNOWN → the gate is inert (note-2).
  resolveOccupantBootAt?: (nodeId: NodeId) => string | null;
}

interface ContextUsageRow {
  node_id: NodeId;
  session_id: string | null;
  session_name: SessionName | null;
  availability: string;
  reason: string | null;
  source: string | null;
  used_percentage: number | null;
  remaining_percentage: number | null;
  context_window_size: number | null;
  total_input_tokens: number | null;
  total_output_tokens: number | null;
  current_usage: string | null;
  transcript_path: string | null;
  sampled_at: string | null;
  updated_at: string;
}

export class ContextUsageStore {
  readonly db: Database.Database;
  readonly healthSamples: ContextUsageSamples | undefined;
  private readonly sources: ContextUsageSources;

  private readonly resolveOccupantBootAt?: (nodeId: NodeId) => string | null;
  constructor(db: Database.Database, opts: ContextUsageStoreOpts, sources: ContextUsageSources) {
    this.db = db;
    this.healthSamples = opts.healthSamples;
    this.sources = sources;
    this.resolveOccupantBootAt = opts.resolveOccupantBootAt;
  }

  /**
   * GHOST-STAGE (c-id): is this reading from a generation PRIOR to the node's live occupant?
   * A reading sampled strictly before the current occupant booted belongs to a retired tenure
   * (the frozen-88% specimen in the mixed-gen window after handover, where the name is reused so
   * session_mismatch cannot catch it). Returns false when boot time is UNKNOWN or the reading has
   * no sampled_at — the gate is inert (note-2: never treat unknown as stale), leaving
   * session_mismatch + freshness as the remaining guards. boot_at is SQLite datetime('now') (UTC,
   * no zone marker), so it is parsed as UTC; a bare Date.parse would read it as local time.
   */
  private isPriorGenerationReading(nodeId: NodeId, sampledAt: string | null): boolean {
    if (!sampledAt) return false;
    const bootAt = this.resolveOccupantBootAt?.(nodeId) ?? null;
    if (!bootAt) return false;
    const sampled = Date.parse(sampledAt);
    const boot = parseSqliteUtcMs(bootAt);
    if (Number.isNaN(sampled) || Number.isNaN(boot)) return false;
    return sampled < boot;
  }

  /** Get the sidecar file path for a session. */
  getSidecarPath(sessionName: string): string { return this.sources.getSidecarPath(sessionName); }

  /** Best-effort invalidation before a successor writes its own sidecar. */
  invalidateOccupantSidecar(sessionName: SessionName): void { this.sources.invalidateOccupantSidecar(sessionName); }

  /** Read and parse a sidecar JSON file. Returns discriminated result. */
  readSidecar(sessionName: string): { ok: true; data: SidecarRaw } | { ok: false; reason: "missing_sidecar" | "parse_error" } {
    return this.sources.readSidecar(sessionName);
  }

  /** Read sidecar and normalize into ContextUsage in one step. */
  readAndNormalize(sessionName: string): ContextUsage {
    const result = this.readSidecar(sessionName);
    if (!result.ok) return this.unknownUsage(result.reason);
    return this.normalizeSample(result.data);
  }

  /** Read the latest Codex token_count event for a thread and normalize it. */
  readCodexAndNormalize(input: { threadId: string | null | undefined; sessionName: SessionName }): ContextUsage {
    const threadId = input.threadId?.trim();
    if (!threadId) return this.unknownUsage("no_data");

    const thread = this.sources.readCodexThread(threadId);
    if (!thread?.rolloutPath) return this.unknownUsage("no_data");

    const tokenEvent = this.sources.readLatestCodexTokenCount(thread.rolloutPath);
    if (!tokenEvent) return this.unknownUsage("no_data");

    return this.normalizeCodexTokenCount({
      event: tokenEvent,
      sessionName: input.sessionName,
      threadId,
      transcriptPath: thread.rolloutPath,
    });
  }

  /** Resolve an explicitly selected native thread, even before its first token count. */
  readCodexTranscriptPath(threadId: string, codexHome?: string): string | null {
    return this.sources.readCodexThread(threadId, codexHome)?.rolloutPath ?? null;
  }

  /** Normalize raw sidecar data into a ContextUsage record. */
  normalizeSample(raw: SidecarRaw | null): ContextUsage {
    if (!raw) {
      return this.unknownUsage("missing_sidecar");
    }

    const cw = raw.context_window;
    if (!cw || typeof cw.used_percentage !== "number") {
      return this.unknownUsage("parse_error");
    }

    const sampledAt = raw.sampled_at ?? null;
    const fresh = sampledAt ? this.isFresh(sampledAt) : false;

    return {
      availability: "known",
      reason: null,
      source: "claude_statusline_json",
      usedPercentage: cw.used_percentage ?? null,
      remainingPercentage: cw.remaining_percentage ?? null,
      contextWindowSize: cw.context_window_size ?? null,
      totalInputTokens: cw.total_input_tokens ?? null,
      totalOutputTokens: cw.total_output_tokens ?? null,
      currentUsage: this.normalizeCurrentUsage(cw.current_usage),
      transcriptPath: raw.transcript_path ?? null,
      sessionId: raw.session_id ?? null,
      sessionName: raw.session_name ?? null,
      sampledAt,
      fresh,
      clientCostEstimateUsd: typeof raw.cost?.total_cost_usd === "number" && Number.isFinite(raw.cost.total_cost_usd) ? raw.cost.total_cost_usd : null,
    };
  }

  /** Normalize a Codex token_count JSONL event into ContextUsage. */
  private normalizeCodexTokenCount(input: {
    event: CodexTokenCountEvent;
    sessionName: SessionName;
    threadId: string;
    transcriptPath: string;
  }): ContextUsage {
    const info = input.event.payload?.info;
    const usage = info?.last_token_usage;
    const contextWindowSize = info?.model_context_window;

    if (!usage || typeof contextWindowSize !== "number" || contextWindowSize <= 0) {
      return this.unknownUsage("parse_error");
    }

    const inputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : null;
    const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : null;
    const totalTokens = typeof usage.total_tokens === "number"
      ? usage.total_tokens
      : (inputTokens ?? 0) + (outputTokens ?? 0);
    const usedPercentage = clampPercentage(Math.round((totalTokens / contextWindowSize) * 100));
    const remainingPercentage = clampPercentage(100 - usedPercentage);
    const sampledAt = input.event.timestamp ?? null;

    return {
      availability: "known",
      reason: null,
      source: "codex_token_count_jsonl",
      usedPercentage,
      remainingPercentage,
      contextWindowSize,
      totalInputTokens: inputTokens,
      totalOutputTokens: outputTokens,
      currentUsage: this.normalizeCurrentUsage({
        last_token_usage: usage,
        model_context_window: contextWindowSize,
      }),
      transcriptPath: input.transcriptPath,
      sessionId: input.threadId,
      sessionName: input.sessionName,
      sampledAt,
      fresh: sampledAt ? this.isFresh(sampledAt) : false,
    };
  }

  /** Persist a context usage record for a node. Upserts. */
  persist(nodeId: NodeId, usage: ContextUsage): void {
    this.db.prepare(`
      INSERT INTO context_usage (
        node_id, session_id, session_name, availability, reason, source,
        used_percentage, remaining_percentage, context_window_size,
        total_input_tokens, total_output_tokens, current_usage,
        transcript_path, sampled_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(node_id) DO UPDATE SET
        session_id = excluded.session_id,
        session_name = excluded.session_name,
        availability = excluded.availability,
        reason = excluded.reason,
        source = excluded.source,
        used_percentage = excluded.used_percentage,
        remaining_percentage = excluded.remaining_percentage,
        context_window_size = excluded.context_window_size,
        total_input_tokens = excluded.total_input_tokens,
        total_output_tokens = excluded.total_output_tokens,
        current_usage = excluded.current_usage,
        transcript_path = excluded.transcript_path,
        sampled_at = excluded.sampled_at,
        updated_at = datetime('now')
    `).run(
      nodeId,
      usage.sessionId,
      usage.sessionName,
      usage.availability,
      usage.reason,
      usage.source,
      usage.usedPercentage,
      usage.remainingPercentage,
      usage.contextWindowSize,
      usage.totalInputTokens,
      usage.totalOutputTokens,
      usage.currentUsage,
      usage.transcriptPath,
      usage.sampledAt,
    );
  }

  /** Get context usage for a single node. Session-aware: mismatched session returns unknown. */
  getForNode(nodeId: NodeId, currentSessionName: string | null): ContextUsage {
    if (!currentSessionName) return this.unknownUsage("not_managed");

    const row = this.db.prepare("SELECT * FROM context_usage WHERE node_id = ?").get(nodeId) as ContextUsageRow | undefined;
    if (!row) return this.unknownUsage("no_data");

    // Session mismatch guard: prevent stale cross-session inheritance
    if (row.session_name && row.session_name !== currentSessionName) {
      return this.unknownUsage("session_mismatch");
    }

    // GHOST-STAGE (c-id): generation guard. Under handover the name is REUSED, so session_mismatch
    // passes while the table still holds the retiree's pre-boot reading (the mixed-gen window).
    // Reject readings from before the live occupant booted → insufficient-data, evaluate current-gen only.
    if (this.isPriorGenerationReading(nodeId, row.sampled_at)) {
      return this.unknownUsage("stale_generation");
    }

    return this.rowToUsage(row);
  }

  /** Batch get context usage for multiple nodes. Session-aware per entry. */
  getForNodes(entries: Array<{ nodeId: string; currentSessionName: SessionName | null }>): Map<string, ContextUsage> {
    const result = new Map<string, ContextUsage>();
    if (entries.length === 0) return result;

    const nodeIds = entries.map((e) => e.nodeId);
    const sessionMap = new Map(entries.map((e) => [e.nodeId, e.currentSessionName]));

    const rows = this.db.prepare(
      `SELECT * FROM context_usage WHERE node_id IN (${nodeIds.map(() => "?").join(",")})`
    ).all(...nodeIds) as ContextUsageRow[];

    const rowMap = new Map<string, ContextUsageRow>(rows.map((r) => [r.node_id, r]));

    for (const entry of entries) {
      if (!entry.currentSessionName) {
        result.set(entry.nodeId, this.unknownUsage("not_managed"));
        continue;
      }

      const row = rowMap.get(entry.nodeId);
      if (!row) {
        result.set(entry.nodeId, this.unknownUsage("no_data"));
        continue;
      }

      if (row.session_name && row.session_name !== entry.currentSessionName) {
        result.set(entry.nodeId, this.unknownUsage("session_mismatch"));
        continue;
      }

      // GHOST-STAGE (c-id): generation guard — see getForNode. Reject pre-boot (prior-gen) readings.
      if (this.isPriorGenerationReading(mintNodeId(entry.nodeId), row.sampled_at)) { // a stored row answered, so the entry's text is a real node id
        result.set(entry.nodeId, this.unknownUsage("stale_generation"));
        continue;
      }

      result.set(entry.nodeId, this.rowToUsage(row));
    }

    return result;
  }

  /** Create an unknown ContextUsage with an honest reason. */
  unknownUsage(reason: ContextUnknownReason): ContextUsage {
    return {
      availability: "unknown",
      reason,
      source: null,
      usedPercentage: null,
      remainingPercentage: null,
      contextWindowSize: null,
      totalInputTokens: null,
      totalOutputTokens: null,
      currentUsage: null,
      transcriptPath: null,
      sessionId: null,
      sessionName: null,
      sampledAt: null,
      fresh: false,
    };
  }

  /** Check if a sample timestamp is fresh. */
  private isFresh(sampledAt: string): boolean {
    try {
      const age = Date.now() - new Date(sampledAt).getTime();
      return age >= 0 && age < FRESHNESS_THRESHOLD_MS;
    } catch {
      return false;
    }
  }

  /** Convert a DB row to a ContextUsage, applying freshness. */
  private rowToUsage(row: ContextUsageRow): ContextUsage {
    const fresh = row.sampled_at ? this.isFresh(row.sampled_at) : false;
    return {
      availability: row.availability as ContextUsage["availability"],
      reason: row.reason as ContextUsage["reason"],
      source: row.source as ContextUsage["source"],
      usedPercentage: row.used_percentage,
      remainingPercentage: row.remaining_percentage,
      contextWindowSize: row.context_window_size,
      totalInputTokens: row.total_input_tokens,
      totalOutputTokens: row.total_output_tokens,
      currentUsage: row.current_usage,
      transcriptPath: row.transcript_path,
      sessionId: row.session_id,
      sessionName: row.session_name,
      sampledAt: row.sampled_at,
      fresh,
    };
  }

  private normalizeCurrentUsage(value: unknown): string | null {
    if (value == null) return null;
    if (typeof value === "string") return value;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }


}

function clampPercentage(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}
