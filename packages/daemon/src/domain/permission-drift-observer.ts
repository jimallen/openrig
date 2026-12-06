import type { CliProbe } from "./cli-probe.js";
import type { PermissionDriftFacts } from "./permission-drift-facts.js";
import {
  diagnoseRuntimePosture,
  parseClaudePermissionModes,
  type PermissionDriftDiagnostic,
  type PermissionDriftFs,
} from "./permission-drift.js";
import type { NodeId } from "./node-id.js";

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
  private value: string[] | null = null;
  private loading = false;
  private loadedAt = 0;

  constructor(
    private readonly load: () => Promise<string[] | null>,
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  warm(): void {
    if (this.loading || (this.loadedAt > 0 && this.now() - this.loadedAt < this.ttlMs)) return;
    this.loading = true;
    void this.load()
      .then((value) => { this.value = value; })
      .catch(() => { this.value = null; })
      .finally(() => {
        this.loadedAt = this.now();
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
  private readonly fs: PermissionDriftFs;
  private readonly now?: () => Date;

  constructor(
    private readonly input: {
      facts: PermissionDriftFacts;
      fs: PermissionDriftFs;
      now?: () => Date;
    },
  ) {
    this.fs = input.fs;
    this.now = input.now;
  }

  diagnose(nodeId: NodeId): PermissionDriftDiagnostic | null {
    const node = this.input.facts.of(nodeId);
    if (!node) return null;
    return diagnoseRuntimePosture({
      runtime: node.runtime ?? "unknown",
      cwd: node.cwd,
      applied: node.applied,
      fs: this.fs,
      now: this.now,
    });
  }
}
