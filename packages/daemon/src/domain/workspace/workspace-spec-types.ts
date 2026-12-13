/**
 * PL-007 Workspace Primitive — typed workspace kinds enum. Reserved set
 * at v0; adding a sixth kind is a v1+ amendment per the PL-007 product
 * spec. Each kind has folder shape + frontmatter contract + ownership
 * rules (see `frontmatter-validator.ts` for the per-kind required-field
 * map).
 */
export const WORKSPACE_KINDS = ["user", "project", "knowledge", "lab", "delivery"] as const;
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

/** Validate an authored workspace kind and provide the supported values for a refusal. */
export function workspaceKindValidation(value: unknown): { valid: boolean; supportedKinds: string } {
  return { valid: typeof value === "string" && (WORKSPACE_KINDS as readonly string[]).includes(value), supportedKinds: WORKSPACE_KINDS.join(", ") };
}

/** PL-007 — RigSpec.workspace.repos[] entry (typed). */
export interface WorkspaceRepoSpec {
  name: string;
  /** Absolute path after normalization. Authors may declare a path relative to
   *  `workspaceRoot` in YAML; the codec resolves to absolute at parse time. */
  path: string;
  kind: WorkspaceKind;
}

/** PL-007 — Optional RigSpec.workspace block. Rigs without it stay valid;
 *  whoami / node-inventory return a null workspace block in that case. */
export interface WorkspaceSpec {
  workspaceRoot: string;
  repos: WorkspaceRepoSpec[];
  defaultRepo?: string | undefined;
  /** Optional knowledge-canon root (e.g., a shared docs repo path).
   *  Treated as kind=knowledge when surfaced through whoami / UI. */
  knowledgeRoot?: string | undefined;
}

export interface NodeWorkspaceInfo {
  workspaceRoot: string;
  activeRepo: string | null;
  kind: WorkspaceKind | null;
}
