// workspaces-o2ic U2: the file adapter of the worktree sweep's SweepLedger port (domain/worktree-sweep-service.ts): the fingerprint last filed
// for each rig, one file per rig under <OPENRIG_HOME>/worktree-sweep/. Written atomically (a temp file in the same folder, then a rename), so a
// crash mid-write leaves the old fingerprint, never half of one. A file that cannot be read answers null: the notice is filed again, never lost.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RigId } from "../domain/rig-id.js";
import type { SweepLedger } from "../domain/worktree-sweep-service.js";

export const WORKTREE_SWEEP_LEDGER_DIR = "worktree-sweep";

/** A rig id as a file name: anything outside [A-Za-z0-9._-] becomes `_`, so an id can never name a path outside the folder. */
export function ledgerFileName(rigId: RigId): string {
  return `${rigId.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_")}.last`;
}

export function fileWorktreeSweepLedger(openrigHome: string): SweepLedger {
  const dir = path.join(openrigHome, WORKTREE_SWEEP_LEDGER_DIR);
  return {
    lastFiled(rigId) {
      try {
        return readFileSync(path.join(dir, ledgerFileName(rigId)), "utf8");
      } catch {
        return null;
      }
    },
    record(rigId, fingerprint) {
      mkdirSync(dir, { recursive: true });
      const target = path.join(dir, ledgerFileName(rigId));
      const temp = `${target}.${process.pid}.tmp`;
      writeFileSync(temp, fingerprint, "utf8");
      renameSync(temp, target);
    },
  };
}
