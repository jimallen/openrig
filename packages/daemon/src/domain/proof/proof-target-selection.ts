import * as path from "node:path";
import { JudgmentError } from "./judgments.js";

/** A project as needed to choose the proof root; implementations supply catalog facts. */
export interface ProofTargetProject {
  id: string;
  root: string;
  missionsRoot: string;
}

/** Reads are explicit ports, keeping catalog and filesystem access outside target selection. */
export interface ProofTargetFacts<Owner extends { slicesRoot: string }> {
  catalogued(id: string): ProofTargetProject | null;
  project(id: string): ProofTargetProject;
  workspaceRoot(): string | null;
  workspaceOwner(): Owner;
  scopeExists(root: string | null, scope: string): boolean;
}

const QUALIFIED_SCOPE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63}):(.*)$/;

/** Resolve literal scope before a catalog-qualified prefix and preserve the prepared-root guard. */
export function selectProofTarget<Owner extends { slicesRoot: string }>(
  input: { rawScope: string | undefined; project: unknown; expectedRoot: unknown },
  facts: ProofTargetFacts<Owner>,
): { root: string; evidenceRoot: string; scope: string | undefined; owner: Owner | null; project: { id: string; root: string } | null } {
  const { rawScope, project, expectedRoot } = input;
  if (project !== undefined && typeof project !== "string") throw new JudgmentError("judgment_invalid", "Project must be a catalog project id");
  if (expectedRoot !== undefined && typeof expectedRoot !== "string") throw new JudgmentError("judgment_invalid", "projectRoot must be the root a prepared read returned");
  let qualified = rawScope === undefined || path.win32.isAbsolute(rawScope) ? null : QUALIFIED_SCOPE.exec(rawScope);
  if (qualified) {
    const flagged = project !== undefined ? facts.catalogued(project) : null;
    const literalRoot = flagged ? flagged.missionsRoot : project === undefined ? facts.workspaceRoot() : null;
    if (facts.scopeExists(literalRoot, rawScope!) || !facts.catalogued(qualified[1]!)) qualified = null;
  }
  const id = qualified?.[1] ?? project;
  if (qualified && qualified[1] !== undefined && project !== undefined && project !== qualified[1]) throw new JudgmentError("project_conflict", `Scope names project ${qualified[1]} but --project names ${project}; select one project`);
  const scope = qualified ? qualified[2]! : rawScope;
  if (id === undefined) {
    const owner = facts.workspaceOwner();
    return { root: owner.slicesRoot, evidenceRoot: path.dirname(owner.slicesRoot), scope, owner, project: null };
  }
  const selected = facts.project(id);
  if (typeof expectedRoot === "string" && expectedRoot !== selected.root) throw new JudgmentError("project_changed", `Project ${id} now resolves to ${selected.root}, not the ${expectedRoot} the prepared read used; read the proof again`, 409);
  return { root: selected.missionsRoot, evidenceRoot: selected.root, scope, owner: null, project: { id: selected.id, root: selected.root } };
}
