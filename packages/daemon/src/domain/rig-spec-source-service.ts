// OF-102: an operator records (or replaces) the spec source of a rig that already exists, so
// `rig seat launch --fresh --startup-from spec` can re-read that rig's startup policy. Only
// rigs.spec_source_path changes; no node, session or startup context is touched here.
import nodePath from "node:path";
import type { RigRecords } from "./rig-records.js";
import type { LifecycleBroadcast } from "./rig-record-lifecycle.js";
import type { RigRepository } from "./rig-repository.js";
import { reanchorShippedSpecPath } from "./builtin-startup-files.js";
import { RigSpecCodec } from "./rigspec-codec.js";
import { resolveRigSpecForHost, RigSpecSchema } from "./rigspec-schema.js";
import type { SpecHostSelector, SpecHostSelectorResolver } from "./rigspec-host-overlay.js";
import { declaresRig } from "./seat-mcp-servers.js";
import { judgeSpecSource, readSpecSource, type SpecSourceFiles, type SpecSourceTrust } from "./recorded-spec-source-judge.js";

export type { SpecSourceFiles } from "./recorded-spec-source-judge.js";
import { specMemberForSeat } from "./surge-seat.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";

export type SpecSourceRefusalCode =
  | "rig_not_found" | "missing_operator" | "missing_path" | "path_not_absolute"
  | "spec_untrusted" | "spec_unreadable" | "spec_invalid" | "spec_mismatch" | "spec_packaged_elsewhere"
  | "spec_host_ambiguous" | "spec_host_identity_unavailable"
  /** The rig records port is not wired: the change cannot be committed, so nothing is changed. */
  | "rig_records_unavailable";

export interface SpecSourceShow {
  ok: true; rigId: RigId; rigName: string;
  /** As recorded, spelling kept (a link stays a link); null when none was recorded. */
  specSource: string | null;
  /** Where the recorded spelling leads now, or null when nothing is recorded or it cannot be read. */
  resolvedPath: string | null;
  /** Why a recorded source cannot be read now; null when it can or none is recorded. */
  unavailable: string | null;
  /** workspaces-j6qm: host overlay key active for this host when the recorded spec loads; null when none matches or unavailable. */
  hostOverlay: string | null;
}

export type SpecSourceSetResult =
  | { ok: true; rigId: RigId; rigName: string; from: string | null; to: string; changed: boolean; resolvedPath: string; hostOverlay: string | null; effect: string;
      /** Seats whose runtime, agent_ref or profile differ from this spec: a fresh launch of each would be refused. */
      warnings: string[] }
  | { ok: false; code: SpecSourceRefusalCode; message: string; mismatches?: string[] };

const EFFECT = "Only the recorded spec source changed. No seat, session or saved startup context was touched. "
  + "From now on, because `spec` is the default startup source, a plain `rig seat launch --fresh` and every seat listed with --fresh "
  + "in a restore or `rig up --existing` re-read their startup files from this source instead of replaying the saved ones. "
  + "Pass --startup-from stored to replay the saved files.";

export type OperatorIdentity = "transport:v1" | "claimed:v1";

interface Declared { runtime: string | null; agentRef: string | null; profile: string | null }

/** Describe one difference without confusing an absent value with a name. */
export function specSourceFieldDrift(field: "runtime" | "agent_ref" | "profile", declared: string | null | undefined, seat: string | null | undefined): string | null {
  if ((declared ?? null) === (seat ?? null)) return null;
  return `${field} ${declared == null ? "not declared" : declared} (seat: ${seat == null ? "not set" : seat})`;
}
/** `declared` finds the member that declares a seat: its own, or for a surge seat (`<pod>.<member><N>`) the member it copies. */
type Loaded = { ok: true; resolvedPath: string; specName: string; raw: Record<string, unknown>; matchedHost: string | null; declared: (logicalId: LogicalId) => Declared | null }
  | { ok: false; code: "spec_unreadable" | "spec_invalid" | "spec_host_ambiguous" | "spec_host_identity_unavailable"; message: string };

/** Read a spec source: links followed, parsed and validated. `show` reads it the way a fresh launch does (re-anchored to the
 *  running install when it is a shipped spec); `set` reads exactly the file it judges and records (`reanchor: false`). */
function loadSpec(files: SpecSourceFiles, specSource: string, reanchor = true, hostSelector: SpecHostSelector = {}): Loaded {
  const exists = (p: string) => { try { files.realpath(p); return true; } catch { return false; } };
  const read = readSpecSource(files, reanchor ? reanchorShippedSpecPath(specSource, undefined, exists) : specSource);
  switch (read.kind) {
    case "absent": return { ok: false, code: "spec_unreadable", message: `${specSource} does not exist (or a link on its path leads nowhere).` };
    case "refused": return { ok: false, code: "spec_unreadable", message: `${specSource} was refused: ${read.message}.` };
    case "unreadable": return { ok: false, code: "spec_unreadable", message: `${specSource} could not be read (${read.code ?? read.message}).` };
    case "read": break;
  }
  const resolvedPath = read.resolvedPath;
  const yaml = read.text;
  let raw: unknown;
  try { raw = RigSpecCodec.parse(yaml); } catch (err) {
    return { ok: false, code: "spec_invalid", message: `${specSource} does not parse as a rig spec (${(err as Error).message}).` };
  }
  const validation = RigSpecSchema.validate(raw);
  if (!validation.valid) {
    return { ok: false, code: "spec_invalid", message: `${specSource} is not a valid rig spec (${validation.errors.join("; ")}).` };
  }
  const resolved = resolveRigSpecForHost(raw as Record<string, unknown>, hostSelector);
  if (!resolved.ok) {
    return { ok: false, code: resolved.error, message: resolved.message };
  }
  const { spec, raw: effectiveRaw, matchedHost } = resolved;
  const declared = (logicalId: LogicalId): Declared | null => {
    const found = specMemberForSeat(spec.pods, logicalId);
    if (!found) return null;
    const { member } = found;
    return { runtime: member.runtime ?? null, agentRef: member.agentRef ?? null, profile: member.profile ?? null };
  };
  return { ok: true, resolvedPath, specName: spec.name, raw: effectiveRaw, matchedHost, declared };
}

export class RigSpecSourceService {
  private readonly deps: {
    rigRepo: RigRepository;
    /** The commit of a recorded spec source (workspaces-pocg.9 U12a-1a); absent only where the daemon did not wire it, and then `set` refuses. */
    rigRecords?: RigRecords | undefined;
    /** Tells the subscribers of a committed event, after the commit. */
    broadcast: LifecycleBroadcast;
    /** Where a recorded spec may live, and (trust.files, the SpecSourceFiles port; workspaces-c2w) how a spec source is located and
     *  read. A spec outside these roots is refused whoever asks (Jim, 2026-10-26). */
    trust: SpecSourceTrust;
    /** workspaces-j6qm: resolves this host's overlay selector (`host.name` + `self_host_identity`). */
    specHostSelector?: SpecHostSelectorResolver;
  };
  constructor(deps: {
    rigRepo: RigRepository;
    /** The commit of a recorded spec source (workspaces-pocg.9 U12a-1a); absent only where the daemon did not wire it, and then `set` refuses. */
    rigRecords?: RigRecords | undefined;
    /** Tells the subscribers of a committed event, after the commit. */
    broadcast: LifecycleBroadcast;
    /** Where a recorded spec may live, and (trust.files, the SpecSourceFiles port; workspaces-c2w) how a spec source is located and
     *  read. A spec outside these roots is refused whoever asks (Jim, 2026-10-26). */
    trust: SpecSourceTrust;
    /** workspaces-j6qm: resolves this host's overlay selector (`host.name` + `self_host_identity`). */
    specHostSelector?: SpecHostSelectorResolver;
  }) {
    this.deps = deps;
  }

  show(rigId: RigId): SpecSourceShow | { ok: false; code: "rig_not_found"; message: string } {
    const rig = this.deps.rigRepo.getRig(rigId);
    if (!rig) return { ok: false, code: "rig_not_found", message: `Rig ${rigId} not found.` };
    const specSource = this.deps.rigRepo.getRigSpecSource(rigId);
    let resolvedPath: string | null = null;
    let unavailable: string | null = null;
    let hostOverlay: string | null = null;
    if (specSource) {
      if (!nodePath.isAbsolute(specSource)) unavailable = `${specSource} is not an absolute path, so it cannot be located.`;
      else {
        // Reports what a launch would do: a source the readers would refuse is shown as unavailable, with their reason.
        const judged = judgeSpecSource({ specSource, use: "read", rigName: rig.rig.name, seatFolders: rig.nodes.map((n) => n.cwd).filter((c): c is string => !!c), trust: this.deps.trust });
        if (!judged.ok && judged.code !== "spec_unreadable") unavailable = `A launch would refuse this source: ${judged.message}`;
        else {
          const loaded = loadSpec(this.deps.trust.files, specSource, true, this.deps.specHostSelector?.() ?? {});
          if (loaded.ok) {
            resolvedPath = loaded.resolvedPath;
            hostOverlay = loaded.matchedHost;
          } else {
            unavailable = loaded.message;
          }
        }
      }
    }
    return { ok: true, rigId, rigName: rig.rig.name, specSource, resolvedPath, unavailable, hostOverlay };
  }

  set(input: { rigId: RigId; path: string; operator: string; operatorIdentity: OperatorIdentity; authorizedBy: "operator_bearer" | "trusted_spec_root" }): SpecSourceSetResult {
    const operator = input.operator.trim();
    if (!operator) return { ok: false, code: "missing_operator", message: "An operator is required so the change can be audited." };
    const typed = input.path.trim();
    if (!typed) return { ok: false, code: "missing_path", message: "A spec path is required." };
    if (!nodePath.isAbsolute(typed)) return { ok: false, code: "path_not_absolute", message: `${typed} is not an absolute path; a relative one would depend on the daemon's working directory.` };
    const rig = this.deps.rigRepo.getRig(input.rigId);
    if (!rig) return { ok: false, code: "rig_not_found", message: `Rig ${input.rigId} not found.` };
    const rigRecords = this.deps.rigRecords;
    if (!rigRecords) return { ok: false, code: "rig_records_unavailable", message: "The rig records are not available in this daemon, so the spec source cannot be recorded." };

    // Lexical clean-up only: a link spelling stays a link (OF-32/OF-99).
    const specSource = nodePath.resolve(typed);

    // What is recorded decides which startup files, culture and local: personas a later plain --fresh launch or restore
    // delivers into a live seat, so the file must be one a seat could not have written. The judgement is the shared one
    // every reader applies again at its own read (recorded-spec-source-judge.ts, OF-103): real location under a trusted
    // root (or exactly <shared-docs rigs>/<name>/rig.yaml), ownership and placement, the typed spelling itself under a
    // root, the folder named for this rig or its spec, and (OF-104) a spelling a launch reads as it is.
    // INVARIANT: the value judged is the value recorded, never a re-anchored stand-in: a dev-checkout-shaped path that
    // does not exist would otherwise be judged as the installed specs and then recorded as typed (T6).
    const seatFolders = rig.nodes.map((n) => n.cwd).filter((c): c is string => !!c);
    const judged = judgeSpecSource({ specSource, use: "record", rigName: rig.rig.name, seatFolders, trust: this.deps.trust });
    if (!judged.ok) return { ok: false, code: judged.code, message: judged.message };
    const loaded = loadSpec(this.deps.trust.files, specSource, false, this.deps.specHostSelector?.() ?? {});
    if (!loaded.ok) return { ok: false, code: loaded.code, message: loaded.message };

    // The spec's own name, or, for a project rig (named after its project folder at launch), the name the launch path
    // gives it: the same test `rig seat set-mcp --spec` uses.
    const mismatches: string[] = [];
    const namesRig = loaded.specName === rig.rig.name || rig.nodes.some((n) => declaresRig(loaded.raw, rig.rig.name, n.cwd));
    if (!namesRig) mismatches.push(`the spec is named '${loaded.specName}', this rig is '${rig.rig.name}'`);
    for (const node of rig.nodes) {
      // A surge seat (rig-here's `add-seat <pod> <member><N> --as <member>`) is declared by the member it copies.
      if (!loaded.declared(node.logicalId)) mismatches.push(`seat ${node.logicalId} is not declared in the spec's pods`);
    }
    if (mismatches.length > 0) {
      return { ok: false, code: "spec_mismatch", mismatches,
        message: `${specSource} does not describe rig '${rig.rig.name}': ${mismatches.join("; ")}.` };
    }
    // Not a refusal: a fresh launch refuses a seat whose identity moved, safely, before anything is stopped.
    const warnings: string[] = [];
    // A surge seat is compared with the member it copies.
    for (const node of rig.nodes) {
      const declared = loaded.declared(node.logicalId);
      if (!declared) {
        throw new Error(`Expected seat '${node.logicalId}' to be declared in '${specSource}' after mismatch check`);
      }
      const drift = [
        specSourceFieldDrift("runtime", declared.runtime, node.runtime),
        specSourceFieldDrift("agent_ref", declared.agentRef, node.agentRef),
        specSourceFieldDrift("profile", declared.profile, node.profile),
      ].filter((d): d is string => d !== null);
      if (drift.length > 0) warnings.push(`${node.logicalId}: the spec declares ${drift.join(", ")}; a fresh launch of this seat from the spec would be refused.`);
    }

    const { from, event } = rigRecords.setSpecSource(input.rigId, specSource, { operator, operatorIdentity: input.operatorIdentity, authorizedBy: input.authorizedBy });
    if (!event) {
      return { ok: true, rigId: input.rigId, rigName: rig.rig.name, from, to: specSource, changed: false, resolvedPath: loaded.resolvedPath, hostOverlay: loaded.matchedHost, effect: "Already recorded; nothing changed.", warnings };
    }
    this.deps.broadcast.notify(event);
    return { ok: true, rigId: input.rigId, rigName: rig.rig.name, from, to: specSource, changed: true, resolvedPath: loaded.resolvedPath, hostOverlay: loaded.matchedHost, effect: EFFECT, warnings };
  }
}
