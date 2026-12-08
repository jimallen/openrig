// workspaces-dlno.5 F1: composition adapter resolving a seat's explicit agy skill sources
// from its rig's recorded `spec_source` (zero DB column or migration; mirrors pi-retained-field-lookups.ts).
import type Database from "better-sqlite3";
import type { LogicalId } from "../domain/logical-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { AgyExplicitSkillSource } from "../domain/provider/agy/agy-seat-home.js";
import type { PathJudgeIo } from "../domain/provider/codex/codex-mcp-servers.js";
import type { RigId } from "../domain/rig-id.js";
import type { RigRepository } from "../domain/rig-repository.js";
import { resolveSeatRigSkillSources, type RigSkillSourcesResolution } from "../domain/rig-skill-sources.js";
import type { SessionName } from "../domain/session-name.js";
import type { SpecHostSelector } from "../domain/rigspec-host-overlay.js";

export interface AgySkillSourceLookupDeps {
  trustedSpecRoots: () => string[];
  io: PathJudgeIo;
  recordedExactDepthRoot: () => string;
  runningInstall?: () => string | null;
  hostSelector?: () => SpecHostSelector;
  envSources?: readonly AgyExplicitSkillSource[];
}

export type AgyExplicitSkillSourceResolver = (
  sessionName: SessionName,
  nodeId?: NodeId,
) => readonly AgyExplicitSkillSource[] | RigSkillSourcesResolution;

/**
 * Look up a seat's rig and node by `nodeId` (falling back to the latest `sessions` row for
 * `sessionName`), read the rig's recorded `spec_source`, and resolve any declared `skill_sources`
 * through `resolveSeatRigSkillSources` (bounded by `specSourceTrust` + `specTreeRoot`).
 */
export function agySkillSourceLookup(
  db: Database.Database,
  rigRepo: RigRepository,
  deps: AgySkillSourceLookupDeps,
): (sessionName: SessionName, nodeId?: NodeId) => RigSkillSourcesResolution {
  const envSources = deps.envSources ?? [];
  const nodeBySession = (sessionName: SessionName): NodeId | undefined => {
    const row = db.prepare(
      "SELECT node_id AS nodeId FROM sessions WHERE session_name = ? ORDER BY rowid DESC LIMIT 1",
    ).get(sessionName) as { nodeId: NodeId } | undefined;
    return row?.nodeId;
  };
  const seatByNodeId = (nodeId: NodeId): { rigId: RigId; rigName: string; logicalId: LogicalId; cwd: string | null } | undefined => {
    const row = db.prepare(
      "SELECT n.rig_id AS rigId, r.name AS rigName, n.logical_id AS logicalId, n.cwd AS cwd FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ? LIMIT 1",
    ).get(nodeId) as { rigId: RigId; rigName: string; logicalId: LogicalId; cwd: string | null } | undefined;
    return row;
  };

  return (sessionName: SessionName, nodeId?: NodeId): RigSkillSourcesResolution => {
    const resolvedNodeId = nodeId ?? nodeBySession(sessionName);
    if (!resolvedNodeId) {
      return { ok: true, sources: [...envSources] };
    }
    const seat = seatByNodeId(resolvedNodeId);
    if (!seat) {
      return { ok: true, sources: [...envSources] };
    }
    return resolveSeatRigSkillSources({
      specSource: rigRepo.getRigSpecSource(seat.rigId),
      rigName: seat.rigName,
      node: { logicalId: seat.logicalId, cwd: seat.cwd },
      trustedSpecRoots: deps.trustedSpecRoots(),
      io: deps.io,
      recordedExactDepthRoot: deps.recordedExactDepthRoot,
      ...(deps.runningInstall ? { runningInstall: deps.runningInstall } : {}),
      ...(deps.hostSelector ? { hostSelector: deps.hostSelector() } : {}),
      envSources,
    });
  };
}
