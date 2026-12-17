import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import {
  JudgmentError,
  evidenceAt,
  readMissionReadiness,
  readProjectReadiness,
  type ProjectReadiness,
  readSliceReadiness,
  recordJudgment,
  resolveProofScope,
  resolveProjectRoot,
  type Evidence,
  type JudgeInput,
  type Judgment,
  type MissionReadiness,
  type ProofPolicyRead,
  type ProofWriteFs,
  type ScopeReadiness,
} from "../domain/proof/judgments.js";
import type { Clock } from "../domain/time-values.js";
import { systemClock } from "./system-clock.js";

export const nodeProofFs: ProofWriteFs = {
  exists: (p) => fs.existsSync(p),
  readFile: (p) => {
    try {
      return fs.readFileSync(p, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  },
  readBytes: (p) => {
    try {
      return fs.readFileSync(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  },
  listDir: (p) => fs.readdirSync(p),
  isDirectory: (p) => fs.statSync(p).isDirectory(),
  isFile: (p) => fs.statSync(p).isFile(),
  isSymbolicLink: (p) => fs.lstatSync(p).isSymbolicLink(),
  realpath: (p) => fs.realpathSync(p),
  publishExclusiveReceipt(homeDir: string, targetName: string, content: string): void {
    fs.mkdirSync(homeDir, { recursive: true });
    const temporary = path.join(homeDir, `.write-${randomUUID()}`);
    const target = path.join(homeDir, targetName);
    // Same-directory temp+fsync follows FileWriteService; link publishes without replacing a receipt.
    // Synchronous in the supported daemon writer. A competing process loses the exclusive publication.
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, content);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.linkSync(temporary, target);
      const directory = fs.openSync(homeDir, "r");
      try {
        fs.fsyncSync(directory);
      } finally {
        fs.closeSync(directory);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        throw new JudgmentError("revision_conflict", "Another writer committed first; inspect current readiness", 409);
      }
      throw e;
    } finally {
      fs.unlinkSync(temporary);
    }
  },
};

export const proofFs: ProofWriteFs = nodeProofFs;

export function resolveNodeProjectRoot(dir: string): string {
  return resolveProjectRoot(dir, nodeProofFs);
}

export function nodeEvidenceAt(root: string, dir: string, ref: string): Evidence {
  return evidenceAt(root, dir, ref, nodeProofFs);
}

export function resolveNodeProofScope(root: string, scope: string): string {
  return resolveProofScope(root, scope, nodeProofFs);
}

export function readNodeSliceReadiness(dir: string, readPolicy?: ProofPolicyRead, root?: string): ScopeReadiness {
  return readSliceReadiness(dir, nodeProofFs, readPolicy, root);
}

export function readNodeMissionReadiness(missionDir: string, readPolicy?: ProofPolicyRead, root?: string): MissionReadiness {
  return readMissionReadiness(missionDir, nodeProofFs, readPolicy, root);
}

export function readNodeProjectReadiness(missionsRoot: string, readPolicy?: ProofPolicyRead, root?: string): ProjectReadiness {
  return readProjectReadiness(missionsRoot, nodeProofFs, readPolicy, root);
}

export function recordNodeJudgment(
  missionsRoot: string,
  input: JudgeInput,
  actor: string,
  provenance: string,
  projectRoot?: string,
  clock: Clock = systemClock,
): { judgment: Judgment; readiness: ScopeReadiness; replayed: boolean } {
  return recordJudgment(missionsRoot, input, actor, provenance, projectRoot, nodeProofFs, clock);
}
