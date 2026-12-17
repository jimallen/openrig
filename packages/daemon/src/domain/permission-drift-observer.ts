import type { CliProbe } from "./cli-probe.js";
import type { MonotonicClock } from "./monotonic-clock.js";
import type { PermissionDriftFacts } from "./permission-drift-facts.js";
import {
  diagnoseRuntimePosture,
  parseClaudePermissionModes,
  type PermissionDriftDiagnostic,
  type PermissionDriftFs,
} from "./permission-drift.js";
import type { NodeId } from "./node-id.js";
import type { Clock } from "./time-values.js";

export interface PermissionDriftReader {
  diagnose(nodeId: NodeId): PermissionDriftDiagnostic | null;
}

export async function loadClaudePermissionModes(probe: CliProbe): Promise<string[] | null> {
  try {
    return parseClaudePermissionModes(await probe.toolHelp({ executable: "claude", timeoutMs: 1_000 }));
  } catch {
    return null;
  }
}

/** Warmed outside request handling; cold reads are immediate UNKNOWN. */
export class ClaudePermissionModeCache {
  private readonly load: () => Promise<string[] | null>;
  private readonly clock: MonotonicClock;
  private readonly ttlMs: number;
  private value: string[] | null = null;
  private loading = false;
  private loadedAt = 0;

  constructor(
    load: () => Promise<string[] | null>,
    clock: MonotonicClock,
    ttlMs = 60_000,
  ) {
    this.load = load;
    this.clock = clock;
    this.ttlMs = ttlMs;
  }

  warm(): void {
    if (this.loading || (this.loadedAt > 0 && this.clock.nowMs() - this.loadedAt < this.ttlMs)) return;
    this.loading = true;
    void this.load()
      .then((value) => { this.value = value; })
      .catch(() => { this.value = null; })
      .finally(() => {
        this.loadedAt = this.clock.nowMs();
        this.loading = false;
      });
  }

  read(): string[] | null {
    this.warm();
    return this.value;
  }
}

/** Strict, read-only, generation-aware observer for an explicitly requested seat. */
export class PermissionDriftObserver implements PermissionDriftReader {
  private readonly input: {
      facts: PermissionDriftFacts;
      fs: PermissionDriftFs;
      clock: Clock;
    };
  private readonly fs: PermissionDriftFs;
  private readonly clock: Clock;

  constructor(
    input: {
      facts: PermissionDriftFacts;
      fs: PermissionDriftFs;
      clock: Clock;
    },
  ) {
    this.input = input;
    this.fs = input.fs;
    this.clock = input.clock;
  }

  diagnose(nodeId: NodeId): PermissionDriftDiagnostic | null {
    const node = this.input.facts.of(nodeId);
    if (!node) return null;
    return diagnoseRuntimePosture({
      runtime: node.runtime ?? "unknown",
      cwd: node.cwd,
      applied: node.applied,
      fs: this.fs,
      clock: this.clock,
    });
  }
}
