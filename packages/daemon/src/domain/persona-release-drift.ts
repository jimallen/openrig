import type { NodeId } from "./node-id.js";

/** A SHA-256 digest of the bytes actually delivered or read from a release. */
export type PersonaDigest = string & { readonly __personaDigest: unique symbol };
/** The identity of one deployed agents release. */
export type AgentsReleaseId = string & { readonly __agentsReleaseId: unique symbol };

/** Persisted records carry their digest algorithm; unversioned text hashes are not comparable. */
export const RAW_PERSONA_DIGEST_PREFIX = "sha256-bytes-v1:";

export function personaDigestOf(value: string): PersonaDigest | null {
  return /^[a-f0-9]{64}$/.test(value) ? value as PersonaDigest : null;
}

export function agentsReleaseIdOf(value: string): AgentsReleaseId | null {
  return value !== "" && value !== "." && value !== ".." && !/[\\/]/.test(value) ? value as AgentsReleaseId : null;
}

/** Facts are known only after the current binding is matched to its launch record. */
export type LaunchedPersona =
  | { kind: "known"; releaseId: AgentsReleaseId; relativePath: string; digest: PersonaDigest }
  | { kind: "unknown"; reason: string };

export interface LaunchedPersonaPort {
  launchedPersonaOf(nodeId: NodeId): LaunchedPersona | null;
}

/** The current occupant identity is committed with the binding; delivery evidence is best-effort. */
export interface PersonaLaunchWriter {
  sharesConnectionWith(handle: unknown): boolean;
  beginOccupant(nodeId: NodeId, sessionId: string): string;
  bindOccupant(nodeId: NodeId, sessionId: string, bind: () => void): void;
  nonceForSession(nodeId: NodeId, sessionId: string): string | null;
  recordDelivered(nodeId: NodeId, nonce: string, evidence: { occupantGeneration: string; roleRealpath: string; releaseId: string; relativePath: string; digest: string }): void;
}

export interface PersonaDeliveryEvidence {
  fromDelivered(delivered: { absolutePath: string; realPath: string; digest: string }): { roleRealpath: string; releaseId: string; relativePath: string; digest: string } | null;
}

/** One consistent snapshot of agents deployment, or a named reason it cannot be read. */
export type CurrentPersona =
  | { kind: "known"; releaseId: AgentsReleaseId; digest: PersonaDigest; realpath: string }
  | { kind: "unknown"; reason: string };

export interface DeployedAgentsRelease {
  readCurrentPersona(relativePath: string): CurrentPersona;
}

export type PersonaReleaseDrift =
  | { state: "unknown"; reason: string }
  | { state: "current" | "moved_same_bytes" | "drifted"; launchedRelease: AgentsReleaseId; currentRelease: AgentsReleaseId };

/** A release move is not a drift unless the comparable delivered bytes differ. */
export function evaluatePersonaReleaseDrift(nodeId: NodeId, ports: {
  launched: LaunchedPersonaPort;
  deployed: DeployedAgentsRelease;
}): PersonaReleaseDrift {
  let original: LaunchedPersona | null;
  try { original = ports.launched.launchedPersonaOf(nodeId); }
  catch { return { state: "unknown", reason: "launch provenance unreadable" }; }
  if (!original) return { state: "unknown", reason: "launch provenance unavailable" };
  if (original.kind === "unknown") return { state: "unknown", reason: original.reason };
  let current: CurrentPersona;
  try { current = ports.deployed.readCurrentPersona(original.relativePath); }
  catch { return { state: "unknown", reason: "current persona unreadable" }; }
  if (current.kind === "unknown") return { state: "unknown", reason: current.reason };
  return {
    state: original.digest !== current.digest ? "drifted" : original.releaseId !== current.releaseId ? "moved_same_bytes" : "current",
    launchedRelease: original.releaseId,
    currentRelease: current.releaseId,
  };
}
