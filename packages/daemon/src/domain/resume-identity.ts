// workspaces-pocg.9.7 U12c-4b: RESUME-IDENTITY ATTRIBUTION as a DECIDE over one snapshot (workspaces-sl1, workspaces-kpp; handoffs/pocg9-rules.md, the decider rule).
//
// The invariant: a session row's resume token is only ever a conversation id its own occupant reported, and a forked occupant never records an id another row holds. This is the one place a
// Claude, Codex, Pi or OMP identity is decided. The shape is the decider's:
//   1. the adapter reads the FACTS in one transaction (SessionRecords.resumeIdentityFacts), each unreadable one recorded as a fact and not thrown, plus the launch in flight from the ledger;
//   2. `decideResumeIdentity(facts, report)` is PURE: values in, a plan out. It calls nothing, reads no clock and holds no state;
//   3. `attributeResumeIdentity` applies the plan: the ledger's `hold`, or the adapter's `applyResumeIdentityWrite`. The route calls this one.
// The rank rule, holder refusal and "only into empty" (what the token write itself accepts) stay in the adapter's writeResumeToken until U12c-4d (workspaces-pocg.9.7.1).
//
// Policies, by runtime:
//  - hook policy (Claude, Codex and the rest): by where the hook's generation stands on its seat (generationStanding):
//      current, or none named (a seat OpenRig did not launch): written by its runtime's rules (Claude: the write plus the launch it consumes and the rotation it proves; others: the write at hook rank);
//      superseded (a retiree's late hook): written nowhere;
//      launching (the seat's in-flight launch, not registered yet): held for the registration that consumes it, written nowhere now;
//      foreign (not registered, not in flight, while the seat has a current tenure: a launch the daemon forgot or abandoned): written nowhere, so a restart mid-launch fails closed;
//      unknown (no tenure row: a first-ever launch, or a seat whose history predates the ledger): written as today.
//    A ledger READ that errors fails closed (verify-qa2, second review, F3): foreign whenever the seat has any other session row (or that cannot be read either); unknown only when the hook's own row
//    is the seat's only one.
//  - runner policy (Pi, OMP; workspaces-kpp): only the seat's registered CURRENT occupant is accepted, and anything else is refused before any write.
// Accepted under either policy, the fork-only rule applies: a forked seat never takes an id another row holds, and a fork state that cannot be read fails closed.
// A Claude write also settles the armed launch (workspaces-o9o.72, #1077): the first hook of the current generation consumes the launch unless the launching process is unknown, and a hook that
// resumed the armed id from the launched process proves the rotation.

import type { NodeId } from "./node-id.js";
import type { ResumeTokenHolderRow, SessionRecords, SessionResumeFacts } from "./session-records.js";
import type { ClaudeHookEvidence, HookResumeIdentity, ResumeIdentityDecision, RunnerIdentityRefusal } from "./session-registry.js";
import type { ClaudeLaunchedProcess } from "./native-process-lineage.js";
import { isRetiredRuntime } from "./runtime.js";

/** workspaces-kpp: the runtimes whose session identity comes from OpenRig's own runner (RPC get_state), which always carries the occupant generation it was launched with. Their identity
 *  is written only for the seat's registered current occupant: none is held for a launch in flight and none is written for a seat with no tenure, unlike a Claude or Codex hook. */
const RUNNER_REPORTED_RUNTIMES: ReadonlySet<string> = new Set(["pi"]);

/** The one view of the launch in flight that the attribution needs: which generation it is, and a place to keep a hook's identity for the registration that consumes the launch. */
export interface LaunchStanding {
  /** The generation of the seat's launch in flight (reserved, not yet registered or dropped); null for none. */
  inFlight(seat: NodeId): string | null;
  /** Keep this identity for the registration of the seat's in-flight launch of THIS generation (the last one wins). False, keeping nothing, when that generation is not the one in flight. */
  hold(seat: NodeId, generation: string, identity: HookResumeIdentity): boolean;
}

/** What one hook or runner report carries into the decision. `token: null` is an accepted identity with nothing to record (an OMP file not materialized yet): judged, written nowhere. */
export type ResumeIdentityReport = Omit<HookResumeIdentity, "token"> & { token: string | null; sessionId: string; nodeId: NodeId; generation: string | null };

/** What the adapter is asked to read for one report. */
export interface ResumeIdentityQuery {
  seat: NodeId;
  session: string;
  generation: string | null;
  type: string;
  token: string | null;
}

/** The seat's tenure ledger, as one read of it. `readable: false` means the read faulted; `seatHasOtherSession` is then whether the seat has another session row, null when that cannot be read either (the decision reads null as yes: fail closed). */
export type TenureFact =
  | { readable: true; currentGeneration: string | null; generationRegistered: boolean }
  | { readable: false; seatHasOtherSession: boolean | null };

/** The facts the adapter reads for one report, in one transaction. A fact that could not be read is `null` or `readable: false`, never a throw, so the decision owns every fail-closed rule. */
export interface ResumeIdentityRecordFacts {
  tenure: TenureFact;
  /** Whether a fork's own state says it claims an id another row holds; null when that state is unreadable. False when there is no token to judge. */
  forkClaimsHeldToken: boolean | null;
  /** Whether another row holds the id (needs no fork state). Read only when `forkClaimsHeldToken` is null (null again when it is unreadable too); false otherwise. */
  tokenHeldByAnotherRow: boolean | null;
  /** The launch armed on the row (`--resume <id>`, trimmed); null for none. */
  armedLaunch: string | null;
}

export interface ResumeIdentityFacts extends ResumeIdentityRecordFacts {
  /** The seat's launch in flight, from the ledger; null for none. */
  inFlight: string | null;
}

/** What a Claude write settles on the row beside the token, decided from the armed launch and the hook's evidence. */
export interface ResumeLaunchPlan {
  /** Clear the armed launch: this hook is the first of the current generation and the launching process is not unknown. */
  consumeLaunch: boolean;
  /** The rotation this hook proves (the armed id, and the process that made it); the adapter records it only when the token was actually written. */
  rotation: { from: string; process: ClaudeLaunchedProcess } | null;
}

export type ResumeIdentityPlan =
  | { action: "refuse"; refused: RunnerIdentityRefusal }
  | { action: "hold"; generation: string; identity: HookResumeIdentity }
  | { action: "write"; type: string; token: string; launch: ResumeLaunchPlan | null }
  | { action: "nothing" };

type GenerationStanding = "current" | "superseded" | "launching" | "foreign" | "unknown";

function generationStanding(facts: ResumeIdentityFacts, generation: string): GenerationStanding {
  const launching = facts.inFlight === generation;
  if (!facts.tenure.readable) {
    if (launching) return "launching";
    return (facts.tenure.seatHasOtherSession ?? true) ? "foreign" : "unknown";
  }
  if (facts.tenure.currentGeneration === generation) return "current";
  if (facts.tenure.generationRegistered) return "superseded";
  if (launching) return "launching";
  return facts.tenure.currentGeneration !== null ? "foreign" : "unknown";
}

/** The runner policy's generation check, in its order: the ledger is read first, so an unreadable one answers generation_resolver_error even for a post that names no generation. */
function runnerGenerationRefusal(facts: ResumeIdentityFacts, generation: string | null): RunnerIdentityRefusal | null {
  if (!facts.tenure.readable) return "generation_resolver_error";
  if (!generation) return "generation_unverifiable";
  if (facts.tenure.currentGeneration === null || !facts.tenure.generationRegistered) return "generation_unresolvable";
  if (facts.tenure.currentGeneration !== generation) return "generation_mismatch";
  return null;
}

/** The fork-only rule over its two facts. A fork state that cannot be read (an older schema without nodes.continuity_outcome, or a failed query) fails closed (verify-qa2, second review, F1):
 *  the id is refused when another row holds it, which needs no fork state; and when even that cannot be read, it is refused. */
function forkClaimsHeldToken(facts: ResumeIdentityFacts): boolean {
  if (facts.forkClaimsHeldToken !== null) return facts.forkClaimsHeldToken;
  return facts.tokenHeldByAnotherRow ?? true;
}

/** workspaces-43k2.63 F433: which armed launch a Claude SessionStart may prove the rotation of, before its process lineage is read. Only the
 *  launch's first SessionStart, from the seat's current generation, reporting source "resume" and naming the armed id as its marker,
 *  qualifies. `readArmed` is read only when the hook's own facts qualify; the answer is the armed id, or null. */
export function rotationCandidateLaunch(hook: Pick<ClaudeHookEvidence, "source" | "currentGeneration" | "resumeLaunch" | "resumeLaunchFirst">, readArmed: () => string | null): string | null {
  if (!hook.currentGeneration || hook.source !== "resume" || !hook.resumeLaunch || !hook.resumeLaunchFirst) return null;
  const armed = readArmed();
  return armed && armed === hook.resumeLaunch.trim() ? armed : null;
}

/** What a Claude write settles beside the token: the launch it consumes (workspaces-o9o.72: an unknown launching process leaves the launch armed, so one unreadable process table cannot lose the
 *  rotation for good) and the rotation it proves (#1077: the hook came from the launched process, reported source "resume", and named the armed id as the marker). */
export function planClaudeLaunch(armedLaunch: string | null, token: string, evidence: ClaudeHookEvidence): ResumeLaunchPlan {
  const launchedProcess: ClaudeLaunchedProcess | null | undefined = evidence.launchedProcess;
  const consumeLaunch = armedLaunch !== null && evidence.currentGeneration && !(evidence.launchedProcessUnknown && !launchedProcess);
  const rotation = consumeLaunch && rotationCandidateLaunch(evidence, () => armedLaunch) !== null && launchedProcess && armedLaunch !== token.trim()
    ? { from: armedLaunch, process: { pid: launchedProcess.pid, startedAt: launchedProcess.startedAt } }
    : null;
  return { consumeLaunch: consumeLaunch, rotation };
}

/** The resume-identity DECISION: values in, a plan out. Calls nothing. `refuse` only under the runner policy; otherwise the identity is accepted and the plan says what to do with it. */
export function decideResumeIdentity(facts: ResumeIdentityFacts, input: ResumeIdentityReport): ResumeIdentityPlan {
  if (input.runtime !== null && RUNNER_REPORTED_RUNTIMES.has(input.runtime)) {
    const refused = runnerGenerationRefusal(facts, input.generation);
    if (refused) return { action: "refuse", refused };
  } else if (input.generation) {
    const standing = generationStanding(facts, input.generation);
    if (standing === "launching") {
      // Not a row yet: held for the registration that consumes the launch. Not persisted.
      if (input.token === null) return { action: "nothing" };
      return { action: "hold", generation: input.generation, identity: { runtime: input.runtime, type: input.type, token: input.token, ...(input.claude ? { claude: input.claude } : {}) } };
    }
    if (standing === "superseded" || standing === "foreign") return { action: "nothing" };
  }
  if (input.token === null || forkClaimsHeldToken(facts)) return { action: "nothing" };
  const launch = input.runtime === "claude-code" && input.claude ? planClaudeLaunch(facts.armedLaunch, input.token, input.claude) : null;
  return { action: "write", type: input.type, token: input.token, launch };
}

/** Read the snapshot, decide, apply: the one entry the routes call. `refused` only under the runner policy; otherwise the identity was accepted and `written` says whether this row's token now came from it. */
export function attributeResumeIdentity(records: SessionRecords, launches: LaunchStanding, input: ResumeIdentityReport): ResumeIdentityDecision {
  const facts: ResumeIdentityFacts = {
    ...records.resumeIdentityFacts({ seat: input.nodeId, session: input.sessionId, generation: input.generation, type: input.type, token: input.token }),
    inFlight: launches.inFlight(input.nodeId),
  };
  const plan = decideResumeIdentity(facts, input);
  switch (plan.action) {
    case "refuse": return { refused: plan.refused };
    case "hold": launches.hold(input.nodeId, plan.generation, plan.identity); return { refused: null, written: false };
    case "write": return { refused: null, written: records.applyResumeIdentityWrite(input.sessionId, plan.type, plan.token, plan.launch) };
    case "nothing": return { refused: null, written: false };
  }
}

/** recordHookResumeIdentity: true when an identity was written (a refusal writes nothing). */
export function recordHookResumeIdentity(records: SessionRecords, launches: LaunchStanding, input: HookResumeIdentity & { sessionId: string; nodeId: NodeId; generation: string | null }): boolean {
  const decision = attributeResumeIdentity(records, launches, input);
  return decision.refused === null && decision.written;
}

/** How a posted session identity stands against the seat it resolved to (workspaces-43k2.10, nzmp F124). Admitted, the identity's runtime is
 *  the seat's stored runtime, null when the seat stores none: never the claim, and never a default. */
export type SessionIdentityAdmission =
  | { admitted: true; runtime: string | null }
  | { admitted: false; refusal: "runtime_retired"; retired: string }
  | { admitted: false; refusal: "runtime_mismatch" };

/** The admission of a posted session identity, before any token or event: the identity is the seat's. A hook may not set identity for a
 *  retired runtime, claimed or stored, nor impersonate one. OF-91: a claim naming another runtime than the seat's is refused whole. A post
 *  that names no runtime makes no claim and is admitted as the seat's runtime. */
export function admitSessionIdentity(claimed: string | null, seatRuntime: string | null): SessionIdentityAdmission {
  if (isRetiredRuntime(claimed)) return { admitted: false, refusal: "runtime_retired", retired: claimed };
  if (isRetiredRuntime(seatRuntime)) return { admitted: false, refusal: "runtime_retired", retired: seatRuntime };
  if (claimed !== null && claimed !== seatRuntime) return { admitted: false, refusal: "runtime_mismatch" };
  return { admitted: true, runtime: seatRuntime };
}

/**
 * workspaces-43k2.78 (U2, F214) / workspaces-dnec: Pure cross-node resume-token exclusivity rule.
 * Returns the sorted, deduplicated session names of OTHER nodes in live (non-archived) rigs that
 * already hold the candidate token. Same-node rows (a continuation onto a new row) and archived
 * rigs (an old generation's history) are excluded. When the subject session does not exist
 * (`subjectNodeId === null`), returns `[]`.
 */
export function decideResumeTokenHoldersElsewhere(
  subjectNodeId: NodeId | null,
  holders: readonly ResumeTokenHolderRow[],
): string[] {
  if (subjectNodeId === null) return [];
  const names: Set<string> = new Set();
  for (const row of holders) {
    if (!row.hasLiveRig) continue;
    if (row.nodeId === subjectNodeId) continue;
    names.add(row.sessionName);
  }
  return [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Query raw holder rows and subject facts from `SessionRecords` and apply the cross-node exclusivity policy. */
export function findResumeTokenHoldersElsewhere(
  records: Pick<SessionRecords, "resumeFactsOf" | "sessionRowsHoldingResumeToken">,
  sessionId: string,
  type: string,
  token: string,
): string[] {
  const holders = records.sessionRowsHoldingResumeToken(type, token);
  const subject = records.resumeFactsOf(sessionId);
  return decideResumeTokenHoldersElsewhere(subject?.nodeId ?? null, holders);
}

/**
 * workspaces-43k2.78 (U2, F214): Pure fork-claim conflict rule.
 * A forked occupant (`continuityOutcome === "forked"`) must never record a token already held by
 * ANY other session row (matching the exact stored token string), including rows in archived rigs:
 * a fork whose parent rig was archived still inherited its parent's conversation id and must not
 * claim that parent/predecessor id as its own.
 */
export function decideIsForkClaimingHeldToken(
  sessionId: string,
  continuityOutcome: string | null,
  holders: readonly ResumeTokenHolderRow[],
  exactToken: string,
): boolean {
  if (continuityOutcome !== "forked") return false;
  return holders.some((row) => row.sessionId !== sessionId && row.resumeToken === exactToken);
}

/** Query raw fork continuity outcome and holder rows from `SessionRecords` and apply the fork-claim conflict policy. */
export function isForkClaimingHeldToken(
  records: Pick<SessionRecords, "continuityOutcomeOfSession" | "sessionRowsHoldingResumeToken">,
  sessionId: string,
  type: string,
  token: string,
): boolean {
  const continuityOutcome = records.continuityOutcomeOfSession(sessionId);
  if (continuityOutcome !== "forked") return false;
  const holders = records.sessionRowsHoldingResumeToken(type, token);
  return decideIsForkClaimingHeldToken(sessionId, continuityOutcome, holders, token);
}

/**
 * workspaces-43k2.78 (U2, F214) / OF-162: The nominal capability key for marking a session's resume
 * token `unproven`, mirroring `MintedResumeProof` (`domain/resume-proof.ts`). Only
 * `markSessionResumeUnproven` in this module mints one after `canMarkResumeUnproven` passes; the
 * adapter refuses any forged or unminted value at compile time (ES private field) and at run time
 * (`unprovenMarkSessionOf` returns `null`), so no holder of `SessionRecords` can bypass OF-162
 * `claude_id`-only eligibility.
 */
class MintedResumeUnprovenMark {
  readonly #sessionId: string;
  constructor(sessionId: string) {
    this.#sessionId = sessionId;
  }
  static sessionOf(value: unknown): string | null {
    return typeof value === "object" && value !== null && #sessionId in value ? value.#sessionId : null;
  }
}

/** Capability minted only by `markSessionResumeUnproven` after OF-162 eligibility passes. */
export type ResumeUnprovenMark = MintedResumeUnprovenMark;

/** The session a minted unproven-mark names; null for anything this module did not mint. */
export function unprovenMarkSessionOf(value: unknown): string | null {
  return MintedResumeUnprovenMark.sessionOf(value);
}

/**
 * workspaces-43k2.78 (U2, F214) / OF-162: Pure eligibility rule for marking a session's resume token unproven.
 * Only a stored, non-blank `claude_id` token is eligible (Claude persists transcripts only once a prompt
 * is submitted; Codex/Pi/empty tokens are not marked unproven).
 */
export function canMarkResumeUnproven(
  facts: Pick<SessionResumeFacts, "resumeType" | "resumeToken"> | null,
): boolean {
  return (
    facts !== null &&
    facts.resumeType === "claude_id" &&
    facts.resumeToken !== null &&
    facts.resumeToken.trim().length > 0
  );
}

/** Check OF-162 eligibility in domain, mint a `ResumeUnprovenMark`, and invoke `setResumeUnproven`. */
export function markSessionResumeUnproven(
  records: Pick<SessionRecords, "resumeFactsOf" | "setResumeUnproven">,
  sessionId: string,
): boolean {
  if (!canMarkResumeUnproven(records.resumeFactsOf(sessionId))) return false;
  return records.setResumeUnproven(new MintedResumeUnprovenMark(sessionId));
}
