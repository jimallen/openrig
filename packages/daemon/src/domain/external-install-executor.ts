import { ulid } from "ulid";
import type { ShellExec } from "./shell-exec.js";
import type { ExternalInstallAction } from "./external-install-planner.js";
import type { MonotonicClock } from "./monotonic-clock.js";

export interface ExternalInstallJournalEntry {
  id: string;
  bootstrapId: string;
  seq: number;
  actionKind: string;
  requirementName: string;
  provider: string | null;
  commandPreview: string | null;
  status: string;
  detail: { stdout: string | null; errorMessage: string | null; durationMs: number };
}

export interface ExternalInstallJournal {
  record(entry: ExternalInstallJournalEntry): void;
}

/** A tagged action with its approval decision */
export interface TaggedAction {
  action: ExternalInstallAction;
  approved: boolean;
}

/** Result of executing a single action */
export interface ExecutionResult {
  actionId: string;
  requirementName: string;
  status: "completed" | "failed" | "skipped";
  command: string | null;
  stdout: string | null;
  errorMessage: string | null;
  durationMs: number;
}

/** Summary of all executed actions */
export interface ExecutionSummary {
  results: ExecutionResult[];
  completed: ExecutionResult[];
  failed: ExecutionResult[];
  skipped: ExecutionResult[];
}

/**
 * Executes approved external install actions via injected ShellExec.
 * Journals everything to bootstrap_actions table.
 * On failure: marks failed, continues to next (no global abort).
 * No automatic uninstall rollback.
 */
export class ExternalInstallExecutor {
  private exec: ShellExec;
  private readonly actionJournal: ExternalInstallJournal;
  private readonly monotonicClock: MonotonicClock;

  constructor(deps: { exec: ShellExec; journal: ExternalInstallJournal; monotonicClock: MonotonicClock }) {
    this.exec = deps.exec;
    this.actionJournal = deps.journal;
    this.monotonicClock = deps.monotonicClock;
  }

  get installJournal(): ExternalInstallJournal {
    return this.actionJournal;
  }

  /**
   * Execute tagged actions. All actions are journaled (including skipped).
   * @param bootstrapId - links journal entries to a bootstrap run
   * @param taggedActions - full action set with approval decisions
   */
  async execute(bootstrapId: string, taggedActions: TaggedAction[], startSeq: number = 1): Promise<ExecutionSummary> {
    const results: ExecutionResult[] = [];

    for (const [i, { action, approved }] of taggedActions.entries()) {
      const seq = startSeq + i;
      const actionId = ulid();

      // Skip: unapproved, manual_only (defense in depth), or no command
      if (!approved || action.classification === "manual_only" || !action.commandPreview) {
        const result: ExecutionResult = {
          actionId,
          requirementName: action.requirementName,
          status: "skipped",
          command: action.commandPreview,
          stdout: null,
          errorMessage: null,
          durationMs: 0,
        };
        this.journal(actionId, bootstrapId, seq, action, "skipped", { stdout: null, errorMessage: null, durationMs: 0 });
        results.push(result);
        continue;
      }

      // Execute
      const start = this.monotonicClock.nowMs();
      try {
        const stdout = await this.exec(action.commandPreview);
        const durationMs = this.monotonicClock.nowMs() - start;
        const result: ExecutionResult = {
          actionId,
          requirementName: action.requirementName,
          status: "completed",
          command: action.commandPreview,
          stdout,
          errorMessage: null,
          durationMs,
        };
        this.journal(actionId, bootstrapId, seq, action, "completed", { stdout, errorMessage: null, durationMs });
        results.push(result);
      } catch (err) {
        const durationMs = this.monotonicClock.nowMs() - start;
        const errorMessage = err instanceof Error
          ? err.message
          : (typeof err === "object" && err !== null && typeof (err as { message?: unknown }).message === "string"
              ? (err as { message: string }).message
              : "unknown error");
        const result: ExecutionResult = {
          actionId,
          requirementName: action.requirementName,
          status: "failed",
          command: action.commandPreview,
          stdout: null,
          errorMessage,
          durationMs,
        };
        this.journal(actionId, bootstrapId, seq, action, "failed", { stdout: null, errorMessage, durationMs });
        results.push(result);
        // Continue to next — no abort
      }
    }

    return {
      results,
      completed: results.filter((r) => r.status === "completed"),
      failed: results.filter((r) => r.status === "failed"),
      skipped: results.filter((r) => r.status === "skipped"),
    };
  }

  private journal(
    id: string,
    bootstrapId: string,
    seq: number,
    action: ExternalInstallAction,
    status: string,
    detail: { stdout: string | null; errorMessage: string | null; durationMs: number },
  ): void {
    this.actionJournal.record({
      id,
      bootstrapId,
      seq,
      actionKind: action.kind,
      requirementName: action.requirementName,
      provider: action.provider,
      commandPreview: action.commandPreview,
      status,
      detail,
    });
  }
}
