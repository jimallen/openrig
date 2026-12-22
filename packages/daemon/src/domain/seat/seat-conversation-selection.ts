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
/** A Claude seat's conversation sources with the session id OpenRig recorded for it (workspaces-vf4pb.5, review-318 F1). */
export interface ClaudeTranscriptSources extends ClaudeConversationSources {
  resumeToken(sessionId: string): string | null;
}
/** Which Claude session a seat is recorded as running, and the transcript its endpoint names; the reader must refuse a file of any other session. */
export interface ClaudeSeatConversation {
  readonly transcriptPath: string;
  readonly conversationId: string;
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
  if (current?.nodeId !== node) return null;
  const session = sources.latestSession(current.nodeId);
  if (session?.id !== current.id || session.origin !== "launched") return null;
  const token = sources.resumeToken(current.id);
  return token ? sources.transcriptPath(token, name) : null;
}

/** The rollout of the Codex conversation a seat's name currently answers for: its current session on its current node, under the same
 *  rule as selectCodexConversation (a launched session's own token, read in its own seat home). workspaces-43k2.59 F430: the message gate
 *  and the open-call read used to fork this with no node or origin check, reading the daemon's CODEX_HOME, which a launched seat's thread
 *  is never recorded in. */
export function currentCodexConversation(name: string, sources: CodexConversationSources): string | null {
  const current = sources.latest(name);
  return current ? selectCodexConversation(name, current.nodeId, sources) : null;
}

export function selectClaudeConversation(name: string, node: string, sources: ClaudeConversationSources): string | null {
  const current = sources.latest(name);
  if (current?.nodeId !== node) return null;
  const endpoint = sources.endpoint(current.nodeId);
  const generation = sources.generation(current.nodeId);
  return generation && endpoint?.generation === generation && endpoint.sessionName === name ? endpoint.transcriptPath : null;
}

/** The Claude conversation a seat's name currently answers for, under the same rule as selectClaudeConversation, bound to the session id
 *  recorded for the seat's current session. The endpoint's path alone is a hook's word: with no recorded id nothing vouches for it. */
export function currentClaudeConversation(name: string, sources: ClaudeTranscriptSources): ClaudeSeatConversation | null {
  const current = sources.latest(name);
  if (!current) return null;
  const transcriptPath = selectClaudeConversation(name, current.nodeId, sources);
  const conversationId = sources.resumeToken(current.id);
  return transcriptPath && conversationId ? { transcriptPath, conversationId } : null;
}

export function selectPiConversation(name: string, node: string, sources: PiConversationSources): string | null {
  const current = sources.latest(name);
  if (current?.nodeId !== node) return null;
  const result = sources.sessionFile(name);
  const evidence = sources.resumeEvidence(name);
  // Adoption copies the same name-keyed sidecar, so the sidecar alone is not proof.
  if (evidence?.sessionId !== current.id || !["scrape", "hook", "operator"].includes(evidence.currentProvenance ?? "")) return null;
  return result.ok && sources.resumeToken(current.id) === result.sessionFile ? result.sessionFile : null;
}

export function selectAgyConversation(name: string, node: string, sources: AgyConversationSources): string | null {
  const current = sources.latest(name);
  if (current?.nodeId !== node) return null;
  return sources.transcriptPath(name);
}
