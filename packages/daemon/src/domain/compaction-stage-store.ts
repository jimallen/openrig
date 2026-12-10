/** One seat's compaction sequence as a restart must find it. `preparation` is the attempt without its AbortController. */
export interface PersistedCompactionSeat {
  sessionName: string;
  stage: "turn_boundary" | "restore_prompt" | "compliance_prompt" | null;
  stageGeneration: string | null;
  stageCycle: string | null;
  manual: { stage: string; reason?: string | undefined; updatedAt: number; operatorInitiated?: boolean | undefined } | null;
  preparation: {
    attemptId: string; occupantGeneration: string | null; mapPath: string; marker: string; mode: "automatic" | "manual";
    status: "sending" | "waiting" | "stopped" | "compact-sent"; delivery: "pending" | "not_sent" | "delivered" | "uncertain";
    deadlineAt: number | null; reason?: string; sends: number; policyWasEnabled: boolean;
    verifiedTargetNode?: string | null; requiresVerifiedTarget?: boolean;
  } | null;
}

/**
 * The enforcer's stages, one row per seat, as the domain asks of them (workspaces-pocg.9 U4a: the port; the SQLite side is
 * adapters/sqlite-compaction-stage-store.ts). A stage that cannot be read is skipped with a warning: a lost stage is the old behaviour, and one
 * damaged row must not stop the daemon's boot or another seat's restore.
 */
export interface CompactionStageStore {
  /** Save (or replace) the seat's sequence. */
  save(seat: PersistedCompactionSeat): void;
  /** Forget the seat's sequence. */
  remove(sessionName: string): void;
  /** Every saved sequence that can still be read. */
  loadAll(): PersistedCompactionSeat[];
}
