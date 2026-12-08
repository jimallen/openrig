// Queue target_repo rule (workspaces-pocg.8 F5; build-arch's review F5 of release-7 c4d904721).
//
// PL-007: a queue row may name a `target_repo`, and an EXPLICIT one must name a repo declared by the SOURCE rig's workspace (the rig the
// sending session belongs to, not the destination's): a typo is refused instead of becoming a tag nobody can resolve. The rule spans two
// aggregates, the queue and the rig's workspace, and used to be applied by HTTP handlers in routes/queue.ts, four times. It is decided here,
// once, from what the rig's workspace declares; the caller says what the refusal looks like.
//
// A source with no declared workspace is not constrained: a session that is not a canonical seat name, a rig this daemon does not know, a rig
// with no workspace block, or a daemon with no rig records at all. There the target_repo stays a free-form tag (back-compat). When several rigs
// share the source's name, the first one's workspace governs.
import { parseSessionName } from "../session-name.js";

/** What a rig's workspace declares: the repo names of the first rig called `rigName`, or null when there is no such rig or it has no workspace block. */
export interface SourceWorkspaces { declaredRepos(rigName: string): readonly string[] | null }

export type TargetRepoDecision =
  | { kind: "allowed" }
  | { kind: "unknown_target_repo"; targetRepo: string; rigName: string; knownRepos: readonly string[] };

export function decideTargetRepo(request: { sourceSession: string; targetRepo: string }, workspaces: SourceWorkspaces | undefined): TargetRepoDecision {
  if (!workspaces) return { kind: "allowed" };
  const source = parseSessionName(request.sourceSession);
  if (source.kind !== "canonical") return { kind: "allowed" };
  const knownRepos = workspaces.declaredRepos(source.rig);
  if (knownRepos === null) return { kind: "allowed" };
  if (!knownRepos.includes(request.targetRepo)) return { kind: "unknown_target_repo", targetRepo: request.targetRepo, rigName: source.rig, knownRepos };
  return { kind: "allowed" };
}
