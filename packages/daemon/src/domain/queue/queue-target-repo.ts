// Queue target_repo rule (workspaces-pocg.8 F5; build-arch's review F5 of release-7 c4d904721).
//
// PL-007: a queue row may name a `target_repo`, and an EXPLICIT one must name a repo declared by the SOURCE rig's workspace (the rig the
// sending session belongs to, not the destination's): a typo is refused instead of becoming a tag nobody can resolve. The rule spans two
// aggregates, the queue and the rig's workspace, and used to be applied by HTTP handlers in routes/queue.ts, four times. It is decided here,
// once, from what the rig's workspace declares; the caller says what the refusal looks like.
//
// A source with no declared workspace is not constrained: a session that is not a canonical seat name, a rig this daemon does not know, a rig
// that is archived or ambiguous by name, a rig with no workspace block, or a daemon with no rig records at all. There the target_repo stays a
// free-form tag (back-compat). Canonical rig resolution (domain/rig-ref.ts) governs: exact id first, unarchived only, never guessing rigs[0].
import { parseSessionName } from "../session-name.js";
import type { RigId } from "../rig-id.js";
import { resolveRigReference, type RigRefLookup } from "../rig-ref.js";

/** What a rig's workspace declares: the repo names of the canonically resolved live rig for `rigRef`, or null when absent, archived, ambiguous, or without a workspace block. */
export interface SourceWorkspaces { declaredRepos(rigName: string): readonly string[] | null }

/** workspaces-1kzs3 (F510): resolve the source rig's declared workspace repos via the ONE canonical rig reference rule (exact id first, unarchived only, never guessing rigs[0] on ambiguity). */
export function sourceWorkspacesFromRigs(
  rigs: RigRefLookup & { getRigWorkspace(rigId: RigId): { readonly repos: readonly { readonly name: string }[] } | null },
): SourceWorkspaces {
  return {
    declaredRepos: (rigRef) => {
      const resolved = resolveRigReference(rigs, rigRef);
      if (resolved.kind !== "found") return null;
      const ws = rigs.getRigWorkspace(resolved.rig.id);
      return ws ? ws.repos.map((r) => r.name) : null;
    },
  };
}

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
