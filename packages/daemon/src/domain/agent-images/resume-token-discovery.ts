// Fork Primitive + Starter Agent Images v0 (PL-016) — runtime-specific
// resume-token discovery.
//
// Given a canonical session name, returns the native conversation id
// the runtime uses for fork/resume. Shared between SnapshotCapturer
// (capture into image) and the /api/agent-images/fork route (one-shot
// fork without snapshot side effect).
//
// Honest failure mode: returns null when no token is available rather
// than fabricating one (docs/as-built/architecture/adapters-and-runtimes.md § Resume honesty).

import type { NodeId } from "../node-id.js";
import type { ResumeTokenFacts } from "./resume-token-facts.js";

import type { DiscoveryOutcome } from "./fork-sources.js";
export type { DiscoveryResult, DiscoveryFailure, DiscoveryOutcome } from "./fork-sources.js";

export function discoverResumeToken(facts: ResumeTokenFacts, sourceSession: string): DiscoveryOutcome {
  const sessionRow = facts.session(sourceSession);
  if (!sessionRow) {
    return {
      ok: false,
      failure: {
        code: "session_not_found",
        message: `Source session '${sourceSession}' not found. Run 'rig ps --nodes' to see what's running.`,
      },
    };
  }
  const nodeRow = facts.node(sessionRow.nodeId);
  const runtime = nodeRow?.runtime ?? null;
  const nodeCwd = nodeRow?.cwd ?? null;
  if (runtime !== "claude-code" && runtime !== "codex") {
    return {
      ok: false,
      failure: {
        code: "runtime_unsupported",
        message: `Source session '${sourceSession}' has runtime '${runtime ?? "(unknown)"}' which has no native fork primitive. Only claude-code and codex sessions can be forked.`,
      },
    };
  }
  if (runtime === "claude-code") {
    const contextSessionId = discoverClaudeContextSessionId(facts, sessionRow.nodeId, sourceSession);
    return {
      ok: true,
      result: { runtime, nativeId: contextSessionId ?? sessionRow.resumeToken ?? null, nodeCwd },
    };
  }
  // Codex managed tmux seats persist the captured native thread id on the
  // sessions row after launch. Use it directly for image capture/fork.
  if (sessionRow.resumeToken) {
    return { ok: true, result: { runtime, nativeId: sessionRow.resumeToken, nodeCwd } };
  }
  // Codex external_cli seats may not have a sessions.resume_token; the
  // external_session_name on the binding row holds the native conversation id.
  const bindingRow = facts.binding(sessionRow.nodeId);
  if (bindingRow?.attachmentType === "external_cli" && bindingRow.externalSessionName) {
    return { ok: true, result: { runtime, nativeId: bindingRow.externalSessionName, nodeCwd } };
  }
  return { ok: true, result: { runtime, nativeId: null, nodeCwd } };
}

function discoverClaudeContextSessionId(
  facts: ResumeTokenFacts,
  nodeId: NodeId,
  sourceSession: string,
): string | null {
  try {
    const row = facts.claudeContext(nodeId);
    if (!row) return null;
    if (row.sessionName && row.sessionName !== sourceSession) return null;
    const nativeId = row.sessionId?.trim();
    return nativeId !== undefined && nativeId.length > 0 ? nativeId : null;
  } catch {
    // Back-compat for minimal test DBs or older stores: fall back to the
    // persisted sessions.resume_token rather than making discovery fail.
    return null;
  }
}
