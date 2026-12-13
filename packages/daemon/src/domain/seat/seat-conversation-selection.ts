import type { NodeId } from "../node-id.js";

/** A name can be recycled, so every selection starts with its current session and node. */
export interface ConversationSession {
  id: string;
  nodeId: NodeId;
}
export interface ConversationSessionLookup {
  latest(name: string): ConversationSession | null;
}
export interface CodexConversationSources extends ConversationSessionLookup {
  latestSession(node: NodeId): { id: string; origin?: string | null } | null;
  resumeToken(sessionId: string): string | null;
  transcriptPath(token: string, name: string): string | null;
}
export interface ClaudeConversationSources extends ConversationSessionLookup {
  endpoint(node: NodeId): { generation: string | null; sessionName: string | null; transcriptPath: string | null } | null;
  generation(node: NodeId): string | undefined;
}
export interface PiConversationSources extends ConversationSessionLookup {
  sessionFile(name: string): { ok: true; sessionFile: string } | { ok: false; reason: string };
  resumeEvidence(name: string): { sessionId: string; currentProvenance: string | null } | null;
  resumeToken(sessionId: string): string | null;
}
export interface AgyConversationSources extends ConversationSessionLookup {
  transcriptPath(name: string): string | null;
}

export function selectCodexConversation(name: string, node: string, sources: CodexConversationSources): string | null {
  const current = sources.latest(name);
  if (!current || current.nodeId !== node) return null;
  const session = sources.latestSession(current.nodeId);
  if (!session || session.id !== current.id || session.origin !== "launched") return null;
  const token = sources.resumeToken(current.id);
  return token ? sources.transcriptPath(token, name) : null;
}

export function selectClaudeConversation(name: string, node: string, sources: ClaudeConversationSources): string | null {
  const current = sources.latest(name);
  if (!current || current.nodeId !== node) return null;
  const endpoint = sources.endpoint(current.nodeId);
  const generation = sources.generation(current.nodeId);
  return generation && endpoint?.generation === generation && endpoint.sessionName === name ? endpoint.transcriptPath : null;
}

export function selectPiConversation(name: string, node: string, sources: PiConversationSources): string | null {
  const current = sources.latest(name);
  if (!current || current.nodeId !== node) return null;
  const result = sources.sessionFile(name);
  const evidence = sources.resumeEvidence(name);
  // Adoption copies the same name-keyed sidecar, so the sidecar alone is not proof.
  if (!evidence || evidence.sessionId !== current.id || !["scrape", "hook", "operator"].includes(evidence.currentProvenance ?? "")) return null;
  return result.ok && sources.resumeToken(current.id) === result.sessionFile ? result.sessionFile : null;
}

export function selectAgyConversation(name: string, node: string, sources: AgyConversationSources): string | null {
  const current = sources.latest(name);
  if (!current || current.nodeId !== node) return null;
  return sources.transcriptPath(name);
}
