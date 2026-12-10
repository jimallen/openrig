// -- Legacy RigSpec types (Phase 3, pre-reboot flat contract) --
// TODO: Remove when AS-T08b/AS-T12 migrate all consumers to pod-aware RigSpec

export interface LegacyRigSpec {
  schemaVersion: number;
  name: string;
  version: string;
  nodes: LegacyRigSpecNode[];
  edges: LegacyRigSpecEdge[];
}

export interface LegacyRigSpecNode {
  id: string;
  runtime: string;
  role?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  cwd?: string | undefined;
  surfaceHint?: string | undefined;
  workspace?: string | undefined;
  restorePolicy?: string;
  packageRefs?: string[];
}

export interface LegacyRigSpecEdge {
  from: string;
  to: string;
  kind: string;
}
