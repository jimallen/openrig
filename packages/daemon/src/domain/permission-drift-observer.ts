import fs from "node:fs";
import nodePath from "node:path";
import type { CliProbe } from "./cli-probe.js";
import type Database from "better-sqlite3";
import { AppliedLaunchObservationStore } from "./applied-launch-observation-store.js";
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

function commandAvailable(env: Readonly<Record<string, string | undefined>>, command: string): boolean {
  const pathValue = env["PATH"];
  if (!pathValue) return false;
  for (const entry of pathValue.split(nodePath.delimiter)) {
    if (!entry) continue;
    try {
      fs.accessSync(nodePath.join(entry, command), fs.constants.X_OK);
      return true;
    } catch {
      // Try the next PATH entry.
    }
  }
  return false;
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

type AccessSync = (path: string, mode?: number) => void;

function productionFs(env: Readonly<Record<string, string | undefined>>, permissionModes: ClaudePermissionModeCache, accessSync: AccessSync): PermissionDriftFs {
  return {
    readFile: (path) => fs.readFileSync(path, "utf8"),
    cwdReadable: (path) => {
      try {
        accessSync(path, fs.constants.R_OK);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EACCES" || code === "EPERM") return false;
        throw error;
      }
    },
    commandAvailable: (command) => commandAvailable(env, command),
    claudePermissionModes: () => permissionModes.read(),
  };
}

/** Strict, read-only, generation-aware observer for an explicitly requested seat. */
export class PermissionDriftObserver implements PermissionDriftReader {
  private readonly observations: AppliedLaunchObservationStore;
  private readonly fs: PermissionDriftFs;
  private readonly now?: () => Date;

  constructor(
    private readonly input: {
      db: Database.Database;
      /** The environment the PATH lookup reads; the composition root hands it in. */
      env: Readonly<Record<string, string | undefined>>;
      fs?: PermissionDriftFs;
      now?: () => Date;
      permissionModes?: ClaudePermissionModeCache;
      accessSync?: AccessSync;
    },
  ) {
    this.observations = new AppliedLaunchObservationStore(input.db);
    // Hermeticity (hotfix qitem-20260822230440-da0d2ad6 FIX 2): construction no
    // longer eagerly warms the mode cache — `read()` self-warms (see the cache),
    // so the eager call added nothing but an execFile("claude","--help") from
    // every constructed-but-unconsulted observer (the daemon test suite built
    // ~72 such apps per run). The production daemon keeps its boot-time warm:
    // startup.ts constructs the observer with an explicitly warmed cache.
    // Never warmed here, so its loader is never asked: a cache that cannot be read is UNKNOWN.
    const permissionModes = input.permissionModes ?? new ClaudePermissionModeCache(() => Promise.resolve(null));
    this.fs = input.fs ?? productionFs(input.env, permissionModes, input.accessSync ?? ((path, mode) => fs.accessSync(path, mode)));
    this.now = input.now;
  }

  diagnose(nodeId: NodeId): PermissionDriftDiagnostic | null {
    const node = this.input.db.prepare("SELECT runtime, cwd FROM nodes WHERE id = ?").get(nodeId) as {
      runtime: string | null;
      cwd: string | null;
    } | undefined;
    if (!node) return null;
    return diagnoseRuntimePosture({
      runtime: node.runtime ?? "unknown",
      cwd: node.cwd,
      applied: this.observations.readCurrent(nodeId),
      fs: this.fs,
      now: this.now,
    });
  }
}
