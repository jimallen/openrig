// workspaces-o2ic U2: the file adapter of the worktree sweep's SweepLedger port (domain/worktree-sweep-service.ts): the fingerprint last filed
// for each rig, one file per rig under <OPENRIG_HOME>/worktree-sweep/. Written atomically (an exclusive 0600 temp file in the same folder,
// then a rename), so a crash mid-write leaves the old fingerprint, never half of one, and the ledger stays owner-only regardless of umask
// (workspaces-5bkq). A file that cannot be read answers null: the notice is filed again, never lost.
import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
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
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = path.join(dir, ledgerFileName(rigId));
      const temp = `${target}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
      const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      let renamed = false;
      try {
        try {
          fchmodSync(fd, 0o600);
          writeFileSync(fd, fingerprint, "utf8");
        } finally {
          closeSync(fd);
        }
        renameSync(temp, target);
        renamed = true;
      } finally {
        if (!renamed) {
          try { unlinkSync(temp); } catch { /* best-effort cleanup of temp we created */ }
        }
      }
    },
  };
}
