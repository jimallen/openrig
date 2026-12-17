import { readdirSync, readFileSync, statSync } from "node:fs";
import type Database from "better-sqlite3";
import type { EventBus } from "../domain/event-bus.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import {
  SimulatorLifecycle,
  type RemovedSeat,
  type SimctlExec,
  type SimulatorClaimFiles,
  type SimulatorErasedNotifierPort,
  type SimulatorLifecycleDeps,
  type SimulatorRecords,
  type SimulatorSettings,
} from "../domain/simulator-lifecycle.js";
import { parseSimulatorClaimDirs } from "../domain/user-settings/ports.js";
import { readResultOf } from "./node-file-io.js";

const KERNEL_RIG_NAME = "kernel";

export class SqliteSimulatorRecords implements SimulatorRecords {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  getRigName(rigId: RigId): string | null {
    const rig = this.db.prepare("SELECT name FROM rigs WHERE id = ?").get(rigId) as { name: string } | undefined;
    return rig?.name ?? null;
  }

  listRigNodes(rigId: RigId, nodeId?: NodeId): RemovedSeat[] {
    return (nodeId === undefined
      ? this.db.prepare("SELECT id AS nodeId, rig_id AS rigId, logical_id AS logicalId FROM nodes WHERE rig_id = ?").all(rigId)
      : this.db.prepare("SELECT id AS nodeId, rig_id AS rigId, logical_id AS logicalId FROM nodes WHERE rig_id = ? AND id = ?").all(rigId, nodeId)
    ) as RemovedSeat[];
  }

  listActiveNonKernelNodes(): RemovedSeat[] {
    return this.db.prepare(
      `SELECT n.id AS nodeId, n.rig_id AS rigId, n.logical_id AS logicalId FROM nodes n
         JOIN rigs r ON r.id = n.rig_id
        WHERE r.archived_at IS NULL AND r.name <> ?`,
    ).all(KERNEL_RIG_NAME) as RemovedSeat[];
  }
}

export const nodeSimulatorClaimFiles: SimulatorClaimFiles = {
  readdir: (dir) => readResultOf(() => readdirSync(dir)),
  statFile: (filePath) => readResultOf(() => {
    const st = statSync(filePath);
    return { isFile: st.isFile(), size: st.size };
  }),
  readText: (filePath) => readResultOf(() => readFileSync(filePath, "utf8")),
};

export interface SimulatorLifecycleCompositionDeps extends Omit<SimulatorLifecycleDeps, "records" | "claimFiles"> {
  db: Database.Database;
  claimFiles?: SimulatorClaimFiles;
}

export function composeSimulatorLifecycle(deps: SimulatorLifecycleCompositionDeps): SimulatorLifecycle {
  const { db, claimFiles, ...rest } = deps;
  return new SimulatorLifecycle({
    ...rest,
    records: new SqliteSimulatorRecords(db),
    claimFiles: claimFiles ?? nodeSimulatorClaimFiles,
  });
}

/**
 * The one place the daemon's settings are wired into the service: the cap and the claim directories, each read fresh from a new
 * store on every use. startup.ts builds the service through this, so a test can build it from a store holding claim_dirs and
 * see the directories the sweep would read.
 */
export function buildSimulatorLifecycle(deps: { db: Database.Database; eventBus: EventBus; clock: SimulatorLifecycleDeps["clock"]; settings: () => SimulatorSettings; simctl?: SimctlExec; platform?: string; log?: (line: string) => void; notifyErased?: SimulatorErasedNotifierPort }): SimulatorLifecycle {
  return composeSimulatorLifecycle({
    clock: deps.clock,
    db: deps.db,
    eventBus: deps.eventBus,
    // test seams only: the daemon passes none, so the service starts disabled until the production entrypoint enables it
    ...(deps.simctl ? { simctl: deps.simctl } : {}),
    ...(deps.platform ? { platform: deps.platform } : {}),
    ...(deps.log ? { log: deps.log } : {}),
    ...(deps.notifyErased ? { notifyErased: deps.notifyErased } : {}),
    capGb: () => Number(deps.settings().resolveOne("simulators.size_cap_gb").value),
    claimDirs: () => parseSimulatorClaimDirs(deps.settings().resolveRawStrict("simulators.claim_dirs").raw),
  });
}
