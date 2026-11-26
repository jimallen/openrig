// workspaces-pocg.9.7.4: how a test records a hook's resume identity now that SessionRegistry no longer carries the decision. Production reads the facts through the
// SessionRecords port, decides in domain/resume-identity.ts and applies through the port; these two do the same for a test that has the records and no route.
import type { NodeId } from "../../src/domain/node-id.js";
import type { SessionRecords } from "../../src/domain/session-records.js";
import { InMemoryLaunchLedger, type LaunchLedger } from "../../src/domain/launch-ledger.js";
import { planClaudeLaunch, recordHookResumeIdentity as decideAndApply } from "../../src/domain/resume-identity.js";
import type { HookResumeIdentity } from "../../src/domain/session-registry.js";

/** The route's path: read the facts, decide (generation standing, fork claims, runner policy), apply. True when an id was written. */
export function recordHookResumeIdentity(
  records: SessionRecords,
  input: HookResumeIdentity & { sessionId: string; nodeId: NodeId; generation: string | null },
  ledger: LaunchLedger = new InMemoryLaunchLedger(),
): boolean {
  return decideAndApply(records, ledger, input);
}

/** A Claude SessionStart hook's id with the evidence of how it began: read the armed launch as a fact, plan it, apply it (no generation standing: the caller names the session). */
export function recordClaudeHookIdentity(records: SessionRecords, seat: NodeId, session: string, type: string, token: string, evidence: Parameters<typeof planClaudeLaunch>[2]): boolean {
  const facts = records.resumeIdentityFacts({ seat, session, generation: null, type, token });
  return records.applyResumeIdentityWrite(session, type, token, planClaudeLaunch(facts.armedLaunch, token, evidence));
}
