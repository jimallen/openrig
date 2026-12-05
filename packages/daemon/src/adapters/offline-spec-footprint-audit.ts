import fs from "node:fs";
import nodePath from "node:path";
import { RigSpecCodec } from "../domain/rigspec-codec.js";
import { RigSpecSchema } from "../domain/rigspec-schema.js";
import { collectRigSpecFootprints } from "../domain/rigspec-preflight.js";
import {
  auditSeatPrefixFootprints,
  DEFAULT_PREFIX_SOFT_BUDGET_TOKENS,
  type SeatPrefixFootprint,
  type SeatPrefixFootprintAdvisory,
} from "../domain/seat-prefix-footprint.js";
import { guardedAgentRefFsOps } from "./node-guarded-file-reader.js";
import { createNodeHostEnvironment } from "./node-host-environment.js";
import { deployedAgentsReleaseRoot } from "./agents-release-root.js";
import { nodePathJudgeIo } from "./node-path-judge-io.js";
import { NODE_CATALOG_GIT_READS } from "./skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "./skill-catalog-tree-reads.js";

export interface OfflineSpecFootprintAuditResult {
  readonly seatFootprints: SeatPrefixFootprint[];
  readonly softBudgetTokens: number;
  readonly advisories: SeatPrefixFootprintAdvisory[];
}

/**
 * Offline per-seat prefix footprint audit for `rig spec audit` (no daemon required).
 * Reads spec files exclusively through the guarded spec-bounded reader; advisories
 * are non-blocking and never mutate files or require network/daemon access.
 */
export function auditSpecPrefixFootprintsOffline(
  rigSpecYaml: string,
  rigRoot: string,
  softBudgetTokens: number = DEFAULT_PREFIX_SOFT_BUDGET_TOKENS,
): OfflineSpecFootprintAuditResult {
  const budget = Math.max(1, Math.floor(softBudgetTokens));
  let parsed: unknown;
  try {
    parsed = RigSpecCodec.parse(rigSpecYaml);
  } catch {
    return { seatFootprints: [], softBudgetTokens: budget, advisories: [] };
  }
  const validation = RigSpecSchema.validate(parsed);
  if (!validation.valid) {
    return { seatFootprints: [], softBudgetTokens: budget, advisories: [] };
  }
  const normalized = RigSpecSchema.normalize(parsed as Record<string, unknown>);
  if (normalized.pods.length === 0) {
    return { seatFootprints: [], softBudgetTokens: budget, advisories: [] };
  }

  const host = createNodeHostEnvironment(() => "tmux");
  const fsOps = {
    readFile: (p: string) => fs.readFileSync(p, "utf8"),
    exists: (p: string) => fs.existsSync(p),
    ...guardedAgentRefFsOps,
    agentsReleaseRoot: deployedAgentsReleaseRoot(host.homeDir()),
  };
  const seatFootprints = collectRigSpecFootprints(normalized, {
    rigRoot: nodePath.resolve(rigRoot),
    fsOps,
    host,
    catalogPathJudgeIo: nodePathJudgeIo(host),
    catalogGitReads: NODE_CATALOG_GIT_READS,
    catalogTreeReads: NODE_CATALOG_TREE_READS,
  });
  const advisories = auditSeatPrefixFootprints(seatFootprints, budget);
  return { seatFootprints, softBudgetTokens: budget, advisories };
}
