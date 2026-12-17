// Workflows in Spec Library + Activation Lens v0 — active lens persistence.
//
// PRD § Item 4: lens selection persists daemon-side across daemon
// restarts + browser refresh. The PRD bounce conditions explicitly
// reject ephemeral state.
//
// Implementation: a small JSON file under OPENRIG_HOME/active-workflow
// -lens.json. Same env-var-aware persistence pattern as UI Enhancement
// Pack v0's file-edit-audit JSONL — no new SQLite table, no new
// migration. The file is rewritten atomically on every set so concurrent
// daemons (rare at single-host MVP) don't tear the read.
//
// Single-active-lens invariant: setting a lens replaces any prior
// lens; clearing removes the file entirely. The store does NOT
// validate that the named workflow_spec actually exists in the
// workflow_specs cache — that's an upstream concern at the route
// layer, since the spec might be uncached temporarily during a
// workspace-surface reconciliation cycle and re-appear before the
// next read.

import type { Clock } from "./time-values.js";

export interface ActiveLensFiles {
  readUtf8(filePath: string): string | null;
  writeAtomically(filePath: string, content: string): void;
  remove(filePath: string): void;
}

export interface ActiveLens {
  specName: string;
  specVersion: string;
  /** ISO timestamp of the most recent activation; useful for
   *  diagnostics + UI staleness display. */
  activatedAt: string;
}

export interface ActiveLensStoreOpts {
  /** Absolute file path. Should fall under the daemon's OPENRIG_HOME so
   *  the lens stays isolated per host. */
  filePath: string;
  files: ActiveLensFiles;
  /** Wall clock for lens activation timestamps. */
  clock: Clock;
}

export class ActiveLensStore {
  private readonly filePath: string;
  private readonly files: ActiveLensFiles;
  private readonly clock: Clock;

  constructor(opts: ActiveLensStoreOpts) {
    this.filePath = opts.filePath;
    this.files = opts.files;
    this.clock = opts.clock;
  }

  get(): ActiveLens | null {
    const raw = this.files.readUtf8(this.filePath);
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<ActiveLens>;
      if (typeof parsed.specName !== "string" || typeof parsed.specVersion !== "string") return null;
      return {
        specName: parsed.specName,
        specVersion: parsed.specVersion,
        activatedAt: typeof parsed.activatedAt === "string" ? parsed.activatedAt : this.clock.now(),
      };
    } catch {
      // Malformed file → treat as no lens. Operator can `rm` to recover.
      return null;
    }
  }

  set(specName: string, specVersion: string): ActiveLens {
    const lens: ActiveLens = {
      specName,
      specVersion,
      activatedAt: this.clock.now(),
    };
    this.files.writeAtomically(this.filePath, JSON.stringify(lens));
    return lens;
  }

  clear(): void {
    this.files.remove(this.filePath);
  }
}
