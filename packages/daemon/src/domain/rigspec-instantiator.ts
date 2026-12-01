import { projectRigWorkspaceRecreatable, unprojectedProjectRigError } from "./project-rig.js";
import type { PathJudgeIo } from "./codex-mcp-servers.js";
import nodePath from "node:path";
import { effortPrecedence, readSeatEffort } from "./seat-effort.js";
import { checkCultureFileWith, resolveCultureFileWith, readGuardedStartupFileWith } from "./culture-file-guard.js";
import type Database from "better-sqlite3";
import {
  resolvePermissionPolicyAttachment,
  resolvePermissionPolicyRefValue,
  type ResolvedPolicyAttachment,
} from "./permission-policy/policy-ref.js";
import { describePdaHolder, type RigRepository } from "./rig-repository.js";
import type { PdaBinding } from "./runner-vocabulary.js";
import { checkRunningNameGuard, confirmStoppedGenerations, goneGenerationRefusal, lifecycleHeldOf, makeRunningSessionCounter, setOff } from "./running-name-guard.js";
import type { SeatInventory } from "./node-inventory.js";
import { shellWord } from "./active-occupant.js";
import type { SessionRecords } from "./session-records.js";
import type { SessionRegistry } from "./session-registry.js";
import type { EventBus } from "./event-bus.js";
import type { NodeLauncher } from "./node-launcher.js";
import type { PreflightSpecContext, RigSpecPreflight } from "./rigspec-preflight.js";
import { deriveCanonicalSessionName, validateSessionComponents, type SessionName } from "./session-name.js";
import type { TaskRef, TaskSeat } from "./seat-tasks/seat-tasks.js";
import type { AdmittedSeatTasks, SeatAdmissionRefusalCode, SeatAdmissionVerdict, SeatsAdmissionVerdict } from "./seat-tasks/seat-admission.js";
import type { HostEnvironment, HostEnvVars } from "./host-environment.js";
import { LegacyRigSpecSchema as RigSpecSchema } from "./rigspec-schema.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import { LegacyRigSpecCodec as RigSpecCodec } from "./rigspec-codec.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import type { LegacyRigSpec as RigSpec, LegacyRigSpecEdge as RigSpecEdge } from "./types.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import { getSeatCwdFault, resolveLaunchCwd, seatCwdFixAdvice } from "./cwd-resolution.js";

// Only these edge kinds constrain launch order
const LAUNCH_DEPENDENCY_KINDS = new Set(["delegates_to", "spawned_by"]);

interface RigInstantiatorDeps {
  db: Database.Database;
  /** The seat inventory (U12d-3a): the running-name guard reads which seats are confirmed gone. */
  inventory: SeatInventory;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  sessionRecords: SessionRecords;
  eventBus: EventBus;
  nodeLauncher: NodeLauncher;
  preflight: RigSpecPreflight;
  tmuxAdapter?: SeatTerminal;
}

export class RigInstantiator {
  readonly db: Database.Database;
  private inventory: SeatInventory;
  private rigRepo: RigRepository;
  private sessionRegistry: SessionRegistry;
  private sessionRecords: SessionRecords;
  private eventBus: EventBus;
  private nodeLauncher: NodeLauncher;
  private preflight: RigSpecPreflight;
  private tmuxAdapter?: SeatTerminal;

  constructor(deps: RigInstantiatorDeps) {
    if (deps.db !== deps.rigRepo.db) {
      throw new Error("RigInstantiator: rigRepo must share the same db handle");
    }
    if (deps.db !== deps.sessionRegistry.db) {
      throw new Error("RigInstantiator: sessionRegistry must share the same db handle");
    }
    if (deps.db !== deps.eventBus.db) {
      throw new Error("RigInstantiator: eventBus must share the same db handle");
    }
    if (deps.db !== deps.nodeLauncher.db) {
      throw new Error("RigInstantiator: nodeLauncher must share the same db handle");
    }
    if (deps.db !== deps.preflight.db) {
      throw new Error("RigInstantiator: preflight must share the same db handle");
    }

    this.db = deps.db;
    this.inventory = deps.inventory;
    this.rigRepo = deps.rigRepo;
    this.sessionRegistry = deps.sessionRegistry;
    this.sessionRecords = deps.sessionRecords;
    this.eventBus = deps.eventBus;
    this.nodeLauncher = deps.nodeLauncher;
    this.preflight = deps.preflight;
    this.tmuxAdapter = deps.tmuxAdapter;
  }

  async instantiate(spec: RigSpec, opts?: { nonInterruptive?: boolean }): Promise<InstantiateOutcome> {
    // 1. Validate
    const raw = RigSpecCodec.parse(RigSpecCodec.serialize(spec));
    const validation = RigSpecSchema.validate(raw);
    if (!validation.valid) {
      return { ok: false, code: "validation_failed", errors: validation.errors };
    }

    // 1b. S5b running-name guard (OPR.0.5.4.11) — the ONE guard shared by every
    // instantiator create path, before any preflight/create/launch spend. A
    // RUNNING same-name rig gets the teaching refusal (preflight's blunt
    // name-exists check downstream still owns the all-stopped case on this path).
    const nameGuard = checkRunningNameGuard({
      findRigsByName: (n) => this.rigRepo.findRigsByName(n),
      countRunningSessions: makeRunningSessionCounter(this.db, this.inventory, lifecycleHeldOf(this.tmuxAdapter)),
    }, spec.name);
    if (!nameGuard.ok) return nameGuard;

    // 2. Preflight
    const preflightResult = await this.preflight.check(spec);
    if (!preflightResult.ready) {
      return { ok: false, code: "preflight_failed", errors: preflightResult.errors, warnings: preflightResult.warnings };
    }

    // 3. Compute launch order BEFORE materialization (detect cycles early)
    let launchOrder: LogicalId[];
    try {
      launchOrder = this.computeLaunchOrder(spec);
    } catch (err) {
      return {
        ok: false,
        code: "instantiate_error",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    // 4. Atomic DB materialization: rig + nodes + edges
    let rigId: RigId;
    const nodeIdMap: Record<string, NodeId> = {}; // logicalId -> DB id
    try {
      const txn = this.db.transaction(() => {
        const rig = this.rigRepo.createRig(spec.name);
        rigId = rig.id;
        if (opts?.nonInterruptive !== undefined) this.rigRepo.setRigNonInterruptive(rig.id, opts.nonInterruptive);

        for (const specNode of spec.nodes) {
          const node = this.rigRepo.addNode(rig.id, mintLogicalId(specNode.id), {
            role: specNode.role,
            runtime: specNode.runtime,
            model: specNode.model,
            effort: specNode.effort,
            cwd: specNode.cwd,
            surfaceHint: specNode.surfaceHint,
            workspace: specNode.workspace,
            restorePolicy: specNode.restorePolicy,
            packageRefs: specNode.packageRefs,
          });
          nodeIdMap[specNode.id] = node.id;
        }

        for (const specEdge of spec.edges) {
          this.rigRepo.addEdge(
            rig.id,
            nodeIdMap[specEdge.from]!,
            nodeIdMap[specEdge.to]!,
            specEdge.kind
          );
        }
      });
      txn();
    } catch (err) {
      return {
        ok: false,
        code: "instantiate_error",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    // 5. Launch nodes in topological order
    const nodeResults: { logicalId: LogicalId; status: "launched" | "failed"; error?: string }[] = [];
    const launchedSessionNames: string[] = [];
    const instantiateWarnings: string[] = [];

    for (const logicalId of launchOrder) {
      const result = await this.nodeLauncher.launchNode(rigId!, logicalId);
      if (result.ok) {
        nodeResults.push({ logicalId, status: "launched" });
        launchedSessionNames.push(result.sessionName);
        if (result.warnings?.length) {
          instantiateWarnings.push(...result.warnings);
        }
      } else {
        nodeResults.push({ logicalId, status: "failed", error: result.message });
      }
    }

    // Check for total launch failure — kill orphan sessions and clean up the rig
    const allFailed = nodeResults.every((n) => n.status === "failed");
    if (allFailed && nodeResults.length > 0) {
      const cleanup = async () => {
        if (this.tmuxAdapter) {
          for (const sessionName of launchedSessionNames) {
            const stopped = await this.tmuxAdapter.killSession(sessionName);
            if (!stopped.ok) return; // Preserve custody when termination was refused/unverified.
          }
        }
        this.rigRepo.deleteRig(rigId!);
      };
      const guard = this.tmuxAdapter?.deliveryGuard;
      if (guard) await guard.lifecycle(Object.values(nodeIdMap), cleanup);
      else await cleanup();
      return {
        ok: false,
        code: "instantiate_error",
        message: "all node launches failed",
      };
    }

    // 6. Propagate restorePolicy to session metadata (best-effort)
    try {
      for (const specNode of spec.nodes) {
        const restorePolicy = specNode.restorePolicy ?? "resume_if_possible";
        const sessions = this.sessionRecords.sessionsOfRig(rigId!);
        const nodeDbId = nodeIdMap[specNode.id];
        const session = sessions.find((s) => s.nodeId === nodeDbId);
        if (session) {
          this.db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?")
            .run(restorePolicy, session.id);
        }
      }
    } catch {
      // Best-effort: import succeeded even if restorePolicy propagation fails
    }

    // 6. Emit rig.imported (best-effort)
    try {
      this.eventBus.emit({
        type: "topology.roster_recorded",
        rigId: rigId!,
        intendedNodeIds: Object.values(nodeIdMap),
        source: "materialized_topology",
      });
      this.eventBus.emit({
        type: "rig.imported",
        rigId: rigId!,
        specName: spec.name,
        specVersion: spec.version,
      });
    } catch {
      // Best-effort: import succeeded even if event persistence fails
    }

    return {
      ok: true,
      result: {
        rigId: rigId!,
        specName: spec.name,
        specVersion: spec.version,
        nodes: nodeResults,
        warnings: instantiateWarnings.length > 0 ? instantiateWarnings : undefined,
      },
    };
  }

  private computeLaunchOrder(spec: RigSpec): LogicalId[] {
    const nodes = spec.nodes;
    const edges = spec.edges;

    const inDegree: Record<string, number> = {};
    const adjacency: Record<string, string[]> = {};

    for (const node of nodes) {
      inDegree[node.id] = 0;
      adjacency[node.id] = [];
    }

    for (const edge of edges) {
      if (!LAUNCH_DEPENDENCY_KINDS.has(edge.kind)) continue;

      let from: string;
      let to: string;

      if (edge.kind === "delegates_to") {
        from = edge.from;
        to = edge.to;
      } else {
        // spawned_by: target (parent) before source (child)
        from = edge.to;
        to = edge.from;
      }

      if (adjacency[from]) {
        adjacency[from]!.push(to);
        inDegree[to] = (inDegree[to] ?? 0) + 1;
      }
    }

    // Topological sort with alphabetical tiebreaker
    const queue = Object.keys(inDegree)
      .filter((id) => inDegree[id] === 0)
      .sort();

    const order: string[] = [];
    while (queue.length > 0) {
      const current = queue.shift()!;
      order.push(current);

      const neighbors = (adjacency[current] ?? []).slice().sort();
      for (const neighbor of neighbors) {
        inDegree[neighbor] = (inDegree[neighbor] ?? 1) - 1;
        if ((inDegree[neighbor] ?? 0) === 0) {
          // Insert sorted
          let inserted = false;
          for (let i = 0; i < queue.length; i++) {
            if (queue[i]!.localeCompare(neighbor) > 0) {
              queue.splice(i, 0, neighbor);
              inserted = true;
              break;
            }
          }
          if (!inserted) queue.push(neighbor);
        }
      }
    }

    // Cycle detection: if not all nodes reached, there's a cycle
    if (order.length !== nodes.length) {
      const missing = nodes.filter((n) => !order.includes(n.id)).map((n) => n.id);
      throw new Error(`Dependency cycle detected among nodes: ${missing.join(", ")}`);
    }

    return order.map((id) => mintLogicalId(id));
  }
}

// -- Pod-aware instantiator (AgentSpec reboot) --

import { RigSpecCodec as PodRigSpecCodec } from "./rigspec-codec.js";
import { RigSpecSchema as PodRigSpecSchema, VALID_EDGE_KINDS } from "./rigspec-schema.js";
import { specMemberForSeat } from "./surge-seat.js";
import { rigPreflight, preflightValidatedSpec } from "./rigspec-preflight.js";
import { resolveAgentRef, type GuardedRigSpecFsOps } from "./agent-resolver.js";
import { resolveNodeConfig, type ResolvedNodeConfig } from "./profile-resolver.js";
import { resolveStartup } from "./startup-resolver.js";
import { planProjection, claudeConflictTargetPath, projectionConflictWarnings, filterProtectedProjections, type ProjectionPlan } from "./projection-planner.js";
import { ProjectionManifestStore } from "./projection-manifest-store.js";
import { StartupOrchestrator } from "./startup-orchestrator.js";
import { PodRepository } from "./pod-repository.js";
import type { AttentionNode, Node, RigSpec as PodRigSpec, RigSpecPod, RigSpecPodMember } from "./types.js";
import type { StartupAction, StartupFile } from "./startup-block.js";
import type { RuntimeAdapter, NodeBinding, ResolvedStartupFile } from "./runtime-adapter.js";
import { cutoverSpecRecipe, storedReplayRefusal, storedReplayWithheld, type CutoverRecipeInput, type SeatSkillProjection, type SeatSkillProjectionResult,
  type SeatStartupRead, type StoredStartupRead } from "./seat-startup-source.js";
import { resolveAgentRefDir } from "./agent-ref-guard.js";
import { rigAdviceHandle } from "./rig-ref.js";
import { reanchorShippedSpecPath } from "./builtin-startup-files.js";
import { judgeSpecSource, type SpecSourceTrust, SPEC_SOURCE_REFUSED } from "./recorded-spec-source-judge.js";
import fs from "node:fs";
import { resolveConcreteHint } from "./runtime-adapter.js";
import { installTopologyDefaults } from "./topology-defaults-installer.js";
import type {
  CompactionStrategy,
  ContinuityPolicyMaterializer,
} from "./continuity-policy-materializer.js";
import type { CatalogTreeReads } from "./skill-catalog-tree-reads.js";
import { isKeptPluginSkill, type CatalogRepositoryReads, type ReconcileSkillLoadoutResult, type SkillLoadout } from "./skill-catalog.js";
import type { NativeRuntime } from "./runtime.js";
import type { SystemWorldResolution } from "./system-world.js";
import { daemonHomeForClaudeConfigDir, normalizeClaudeConfigDir } from "./claude-config-dir.js";
import { logicalId as mintLogicalId, type LogicalId, qualifyLogicalId } from "./logical-id.js";
import { RigId } from "./rig-id.js";
import type { SeatDelivery, SessionLifecycle } from "./seat-terminal.js";
import { nodeId as mintNodeId, type NodeId } from "./node-id.js";
import { AgentImageError, type AgentImageEntry } from "./agent-images/agent-image-types.js";

/** What this file needs of a seat's terminal: SeatDelivery, SessionLifecycle (domain/seat-terminal.ts). */
type SeatTerminal = SeatDelivery & SessionLifecycle;

function defaultCultureStartupFile(): ResolvedStartupFile {
  const assetsRoot = nodePath.resolve(import.meta.dirname, "../../assets");
  return {
    path: "CULTURE-default.md",
    absolutePath: nodePath.join(assetsRoot, "guidance/CULTURE-default.md"),
    ownerRoot: assetsRoot,
    deliveryHint: "guidance_merge",
    required: true,
    appliesOn: ["fresh_start", "restore"],
  };
}

interface PodInstantiatorDeps {
  db: Database.Database;
  /** The seat inventory (U12d-3a): the running-name guard reads which seats are confirmed gone. */
  inventory: SeatInventory;
  /** The host, for the home a seat's authored `~` cwd means. */
  host: Pick<HostEnvironment, "homeDir" | "openrigHome" | "environment">;
  /** The environment the agent-starter registry root is read from; the composition root passes the process environment. */
  env: NodeJS.ProcessEnv;
  /** OF-103: where a rig's recorded spec source may live, and (workspaces-c2w) how the judge reads a spec; judged again at every
   *  fresh-launch read. Required, never defaulted: build it with specSourceTrustOf(files, mcp, exactDepthRoot), where the
   *  third argument names the host's shared-docs rigs folder (HostEnvironment.sharedDocsRigsRoot). A caller with no spec roots passes `{ io }`: only a
   *  source at exactly <exactDepthRoot>/<name>/rig.yaml is then trusted, and any other recorded source is refused (it never fails open). */
  specSourceTrust: SpecSourceTrust;
  rigRepo: RigRepository;
  podRepo: PodRepository;
  sessionRegistry: SessionRegistry;
  sessionRecords: SessionRecords;
  eventBus: EventBus;
  nodeLauncher: NodeLauncher;
  startupOrchestrator: StartupOrchestrator;
  fsOps: GuardedRigSpecFsOps;
  /** workspaces-th5v (verify-qa N2): a seat's saved startup context as read, the outbound port rig add's cutover note asks the
   *  stored-replay rule with. Absent: the context cannot be read here, so the note does not offer the stored route. */
  storedStartupContext?: (nodeId: NodeId, cwd: string) => StoredStartupRead;
  /** §6 reconciliation: main's managed Claude activity-hook delivery asset paths, forwarded to
   *  preflight (defaults to daemon-shipped assets; tests inject fixtures). Restores main's proven
   *  threading, dropped when the restacked 4.8 instantiator won the warnings-site conflicts. */
  claudeActivityAssets?: { relayPath?: string; manifestPath?: string };
  adapters: Record<string, RuntimeAdapter>;
  tmuxAdapter?: SeatTerminal;
  /** PL-016 Item 4: optional agent-image library so AgentSpec
   *  session_source: mode: agent_image entries can resolve to the
   *  image's resume token. Optional — when absent, agent_image session
   *  source surfaces a structured error at instantiation time. */
  agentImageLibrary?: import("./agent-images/agent-image-library-service.js").AgentImageLibraryService;
  exec?: (cmd: string) => Promise<string>;
  /** workspaces-o9o.65: the Pi a seat would launch, probed on a seat's PATH for the preflight's version notice. */
  probeSeatRuntime?: import("./rigspec-preflight.js").SeatRuntimeProbe;
  /** OPR.0.5.3.6 — resolves the typed topology.root so a spec's shipped
   *  `topology/` chain-file defaults install at materialization (copy-if-absent,
   *  best-effort). Absent → no defaults install (tests, legacy composition). */
  topologyRootResolver?: () => string;
  /** S15 — whether new seats receive the compact default mental-model pack.
   *  Resolved at materialization so config changes affect future launches. */
  onboardingEnabledResolver?: () => boolean;
  /** S04 — live config resolver for the authoritative managed skill catalog. */
  skillsRootResolver?: () => string;
  /** The path judge for the managed skill catalog root (workspaces-n31). */
  catalogPathJudgeIo: PathJudgeIo;
  /** The Codex MCP trust rule's file-system reads (preflight judges a declared server's place with them). */
  mcpTrustIo?: PathJudgeIo;
  /** Required outbound port for the catalog git judgement; the daemon passes the node adapter and tests pass an adapter or fake. */
  catalogGitReads: CatalogRepositoryReads;
  /** The file tree's reads (workspaces-je62), a sibling of the git port; the daemon passes the node adapter. */
  catalogTreeReads: CatalogTreeReads;
  /** The OpenRig home (workspaces-n31): a catalog root that resolves inside it is not judged; the daemon passes its own. */
  openrigHome?: string;
  /** S05 — selected System World. Resolution failures refuse preflight/launch
   *  rather than falling back to a different system selector. */
  systemWorldResolver?: () => SystemWorldResolution;
  /** S04 — exact-byte catalog projection before a harness starts. Optional
   *  for old tests/embedders; production wires the shared reconciler. `apply: false` is the
   *  check a fresh re-read runs before it stops anything (OF-32 N6); it writes nothing. */
  skillReconciler?: (input: {
    loadout: SkillLoadout;
    runtime: NativeRuntime;
    cwd: string;
    apply: boolean;
    topologyOwner?: string;
  }) => ReconcileSkillLoadoutResult;
  /** S20 P4 — materializes the selected Claude continuity policy by
   *  registering jobs in the existing watchdog engine after startup succeeds. */
  continuityPolicyMaterializer?: Pick<ContinuityPolicyMaterializer, "arm">;
}

export interface MaterializeResult {
  rigId: RigId;
  specName: string;
  specVersion: string;
  nodes: Array<{ logicalId: LogicalId; status: "materialized" }>;
  warnings?: string[];
}

export type MaterializeOutcome =
  | { ok: true; result: MaterializeResult }
  | { ok: false; code: "validation_failed"; errors: string[] }
  | { ok: false; code: "preflight_failed"; errors: string[]; warnings: string[] }
  | { ok: false; code: "target_rig_not_found"; message: string }
  | { ok: false; code: "materialize_conflict"; message: string }
  | { ok: false; code: "materialize_error"; message: string }
  // S5b (OPR.0.5.4.11) — running-name guard refusal on the CREATE branch only
  // (expand/add_member pass targetRigId and are never guarded here).
  | { ok: false; code: "rig_name_running"; message: string; runningRig: { id: RigId; name: string; runningSessionCount: number } }
  // workspaces-gy8r: a seat added to an EXISTING rig was refused by seat admission (seat-admission.ts). Nothing was created.
  | { ok: false; code: SeatAdmissionRefusalCode; message: string };

/** workspaces-gy8r: the admission a door that adds seats to an existing rig runs for every new seat (expand, import into a target rig). */
export type AdmitNewSeats = (seats: readonly TaskSeat[]) => Promise<SeatsAdmissionVerdict>;

export interface LaunchMaterializedNodeResult {
  logicalId: LogicalId;
  nodeId: string; // a failed member that never got a node carries "": a sentinel, not an id
  status: "launched" | "failed" | "attention_required";
  error?: string;
  sessionName?: SessionName;
}

export type LaunchMaterializedOutcome =
  | { ok: true; result: { nodes: LaunchMaterializedNodeResult[]; warnings?: string[] } }
  | { ok: false; code: "validation_failed"; errors: string[] }
  | { ok: false; code: "target_rig_not_found"; message: string };

/** A pod-local edge declared alongside an added member (from/to are member ids
 *  within the pod; resolved against the new member + existing pod-mates). */
export interface AddMemberEdge {
  from: string;
  to: string;
  kind: string;
}

export interface AddMemberResult {
  podId: string;
  podNamespace: string;
  node: {
    logicalId: LogicalId;
    nodeId: string;
    status: "launched" | "failed" | "attention_required";
    error?: string;
    sessionName?: SessionName;
  };
  /** Pod-local edges persisted with the add (empty when none declared). The
   *  endpoints are qualified logical ids. Edges carry no runtime behavior yet
   *  (OPR.0.3.3.24 fence) - they record declared topology intent. */
  edges: Array<{ from: string; to: string; kind: string }>;
  warnings?: string[];
}

/**
 * Outcome of the `add_member` converge op (OPR.0.3.3.24). Mirrors the
 * MaterializeOutcome error vocabulary where it overlaps (validation_failed /
 * preflight_failed) and adds the add-member-specific honest codes
 * (rig_not_found / pod_not_found / member_conflict / edge_unresolved). Every
 * failure carries a human-actionable message or error list (the 3-part
 * honest-error contract that the converge interface surfaces to CLI + MCP).
 */
export type AddMemberOutcome =
  | { ok: true; result: AddMemberResult }
  | { ok: false; code: "rig_not_found"; message: string }
  | { ok: false; code: "pod_not_found"; message: string }
  | { ok: false; code: "member_conflict"; message: string }
  | { ok: false; code: "edge_unresolved"; message: string }
  | { ok: false; code: "materialize_error"; message: string }
  | { ok: false; code: "validation_failed"; errors: string[] }
  | { ok: false; code: "preflight_failed"; errors: string[]; warnings: string[] }
  // workspaces-gy8r: the add_member gate refused the seat (seat-admission.ts). Nothing was created.
  | { ok: false; code: SeatAdmissionRefusalCode; message: string };

/**
 * Pod-aware rig instantiator. Creates pods, nodes, edges, and runs
 * startup orchestration per node with resolved agent specs.
 */
/** #141: rig names with a YAML import in progress, per daemon database. */
const importsInFlight = new WeakMap<Database.Database, Set<string>>();

/** #141: the same-name rigs changed between the stopped check and the create transaction. */
class GenerationChanged extends Error {
  constructor(name: string) {
    super(`The rigs named "${name}" changed while this import was checking them. Nothing was created; retry the import.`);
  }
}

/** The operator-facing reason an agent ref did not resolve (a validation failure lists every error). */
/** First-start retry: does the member the operator re-supplies name the pda agent the retained seat is bound to?
 *  The binding is the seat's identity on the pda server, so another agent, another base URL, none where the seat has
 *  one, or one where it has none is a different seat; and a damaged saved binding proves nothing either way. */
export function retainedPdaBindingAgrees(memberPda: PdaBinding | undefined, node: Pick<Node, "pda" | "pdaBindingUnreadable">): boolean {
  if (node.pdaBindingUnreadable !== undefined) return false;
  return memberPda?.agent === node.pda?.agent && memberPda?.baseUrl === node.pda?.baseUrl;
}

function agentRefFailureMessage(result: Extract<ReturnType<typeof resolveAgentRef>, { ok: false }>): string {
  return result.code === "validation_failed"
    ? (result as { errors: string[] }).errors.join("; ")
    : (result as { error: string }).error;
}

/** workspaces-th5v: a seat and the member its rig's recorded spec declares for it, read as a fresh launch reads them. */
interface RecordedSeatMember {
  kind: "member";
  rig: { rig: { id: RigId; name: string } };
  node: Node;
  /** The file actually read, after re-anchoring and following links. */
  specPath: string;
  rigSpec: PodRigSpec;
  /** The real folder of that file: what the spec's own local: refs resolve against. */
  rigRoot: string;
  pod: RigSpecPod;
  member: RigSpecPodMember;
}

/** A cutover note as a warnings list: none, or the one note. */
function cutoverNotes(note: string | null): string[] {
  return note === null ? [] : [note];
}

/** The refusal a fresh launch gives when the recorded spec source cannot give a seat a startup policy. */
function startupSourceUnavailable(specSource: string, detail: string): SeatStartupRead {
  return { kind: "refused", code: "startup_source_unavailable", specSource, message: `This rig's spec source ${specSource} cannot be used for a fresh launch: ${detail}` };
}

export class PodRigInstantiator {
  readonly db: Database.Database;
  private deps: PodInstantiatorDeps;

  constructor(deps: PodInstantiatorDeps) {
    if (deps.db !== deps.rigRepo.db) throw new Error("PodRigInstantiator: rigRepo must share the same db handle");
    if (deps.db !== deps.sessionRegistry.db) throw new Error("PodRigInstantiator: sessionRegistry must share the same db handle");
    if (deps.db !== deps.eventBus.db) throw new Error("PodRigInstantiator: eventBus must share the same db handle");
    if (deps.db !== deps.nodeLauncher.db) throw new Error("PodRigInstantiator: nodeLauncher must share the same db handle");
    if (!deps.inventory.sharesConnectionWith(deps.db)) throw new Error("PodRigInstantiator: inventory must read the same database connection as db (the running-session count runs inside the create transaction)");
    this.db = deps.db;
    this.deps = deps;
  }

  /** Daemon-wide uniqueness of a pda binding (pda-runtime-design-9l, "The seat spec"): one pda agent is driven by one
   *  seat, in whatever rig. Archived rigs hold no live seat and do not count; `excludeRigIds` are the same-name rigs
   *  that `rig up` is about to archive. Returns the refusal text, or null when the agent is free. The text names the
   *  holding seat and rig, never a token. A seat counts when its saved binding names the agent, when its resume token
   *  does (OF-95), or while a launch of it holds a claim (OF-96). */
  private pdaBindingConflict(binding: PdaBinding | undefined, opts?: { excludeRigIds?: readonly string[] }): string | null {
    if (!binding) return null;
    const holder = this.deps.rigRepo.findPdaDrivers(binding, opts)[0];
    return holder ? describePdaHolder(binding, holder) : null;
  }

  /** One configured catalog root for preflight, materialization, and launch. */
  resolveSkillsRoot(): string | undefined {
    return this.deps.skillsRootResolver?.();
  }

  /** The catalog root's path judge, for every context that resolves a skill loadout (workspaces-n31). */
  catalogJudge(): { catalogPathJudgeIo: PathJudgeIo; mcpTrustIo?: PathJudgeIo; catalogGitReads: CatalogRepositoryReads; catalogTreeReads: CatalogTreeReads; openrigHome?: string } {
    return {
      catalogPathJudgeIo: this.deps.catalogPathJudgeIo,
      ...(this.deps.mcpTrustIo ? { mcpTrustIo: this.deps.mcpTrustIo } : {}),
      catalogGitReads: this.deps.catalogGitReads,
      catalogTreeReads: this.deps.catalogTreeReads,
      ...(this.deps.openrigHome !== undefined ? { openrigHome: this.deps.openrigHome } : {}),
    };
  }

  private systemWorldResolutionContext(): { systemSkills?: string[]; systemWorldError?: string } {
    const resolution = this.deps.systemWorldResolver?.();
    if (!resolution) return {};
    if (!resolution.ok) return { systemWorldError: resolution.error.message };
    return { systemSkills: resolution.manifest?.skills ?? [] };
  }

  private inheritedPermissionPolicy(targetRigId: RigId | undefined): PreflightSpecContext["inheritedPermissionPolicy"] {
    if (!targetRigId) return undefined;
    const provenance = this.deps.rigRepo.getRigPolicyProvenance(targetRigId);
    if (!provenance?.rigRef) return undefined;
    return {
      ref: provenance.rigRef,
      origin: provenance.origin,
      launchPosture: provenance.launchPosture,
      ...(provenance.resolvedTarget ? { resolvedTarget: provenance.resolvedTarget } : {}),
      ...(provenance.declaringDir ? { declaringDir: provenance.declaringDir } : {}),
    };
  }

  async materialize(
    rigSpecYaml: string,
    rigRoot: string,
    opts?: { targetRigId?: RigId; suppressSummaryEvent?: boolean; cwdOverride?: string; admitSeats?: AdmitNewSeats },
  ): Promise<MaterializeOutcome> {
    let raw: unknown;
    try {
      raw = PodRigSpecCodec.parse(rigSpecYaml);
    } catch (err) {
      return { ok: false, code: "validation_failed", errors: [(err as Error).message] };
    }
    const unprojected = unprojectedProjectRigError(raw);
    if (unprojected) return { ok: false, code: "validation_failed", errors: [unprojected] };

    const targetRig = opts?.targetRigId ? this.deps.rigRepo.getRig(opts.targetRigId) : null;
    if (opts?.targetRigId && !targetRig) {
      return { ok: false, code: "target_rig_not_found", message: `Rig "${opts.targetRigId}" not found` };
    }

    const validation = PodRigSpecSchema.validate(raw, {
      externalQualifiedIds: targetRig?.nodes.map((node) => node.logicalId),
    });
    if (!validation.valid) {
      return { ok: false, code: "validation_failed", errors: validation.errors };
    }

    const rigSpec = PodRigSpecSchema.normalize(raw as Record<string, unknown>);
    const preflight = await rigPreflight({
      host: this.deps.host,
      rigSpecYaml,
      rigRoot,
      cwdOverride: opts?.cwdOverride,
      fsOps: this.deps.fsOps,
      skillsRoot: this.resolveSkillsRoot(), ...this.catalogJudge(),
      ...this.systemWorldResolutionContext(),
      rigNameOverride: targetRig?.rig.name,
      externalQualifiedIds: targetRig?.nodes.map((node) => node.logicalId),
      inheritedPermissionPolicy: this.inheritedPermissionPolicy(opts?.targetRigId),
      exec: this.deps.exec, probeSeatRuntime: this.deps.probeSeatRuntime,
      claudeActivityAssets: this.deps.claudeActivityAssets, // §6: restore main's activity-hook asset threading
    });
    if (!preflight.ready) {
      return { ok: false, code: "preflight_failed", errors: preflight.errors, warnings: preflight.warnings };
    }

    // OPR.0.3.3.24: parse/validate/preflight is the separable FRONT-END; the
    // persistence CORE (createPod + create-node + edges + events, in one tx)
    // takes the already-parsed+validated spec so `expand` and the `add_member`
    // converge op compose it WITHOUT fabricating a synthetic rig spec.
    const admitted = await this.admitNewSeats(rigSpec, targetRig?.rig.name, opts?.admitSeats);
    if (!admitted.ok) return admitted;
    return this.materializeValidatedSpec(rigSpec, rigRoot, preflight.warnings, {
      ...(opts?.targetRigId !== undefined ? { targetRigId: opts.targetRigId } : {}),
      ...(opts?.suppressSummaryEvent !== undefined ? { suppressSummaryEvent: opts.suppressSummaryEvent } : {}),
      ...(opts?.cwdOverride !== undefined ? { cwdOverride: opts.cwdOverride } : {}),
      ...(admitted.tasks ? { memberTasks: admitted.tasks } : {}),
    });
  }

  /**
   * materialize with a STRUCTURED front (OPR.0.3.3.24): the YAML-free sibling of
   * materialize(). Runs the SAME front-end (validate + preflight, via the
   * preflight CORE using this adapter's fsOps) on an already-built raw spec
   * OBJECT, then the persistence core - so `expand` (and the add_member op) drop
   * the synthetic-spec YAML round-trip. Byte-identical to materialize(yaml): same
   * validate(externalQualifiedIds), same preflight checks, same MaterializeOutcome
   * error codes (validation_failed / preflight_failed / target_rig_not_found /
   * materialize_conflict). fsOps stays encapsulated here (the expansion service
   * has none) - this wrapper is mechanics only, no behaviour/layering change.
   */
  async materializeStructured(
    raw: unknown,
    rigRoot: string,
    opts?: { targetRigId?: RigId; suppressSummaryEvent?: boolean; cwdOverride?: string; admitSeats?: AdmitNewSeats },
  ): Promise<MaterializeOutcome> {
    const unprojected = unprojectedProjectRigError(raw);
    if (unprojected) return { ok: false, code: "validation_failed", errors: [unprojected] };
    const targetRig = opts?.targetRigId ? this.deps.rigRepo.getRig(opts.targetRigId) : null;
    if (opts?.targetRigId && !targetRig) {
      return { ok: false, code: "target_rig_not_found", message: `Rig "${opts.targetRigId}" not found` };
    }

    const validation = PodRigSpecSchema.validate(raw, {
      externalQualifiedIds: targetRig?.nodes.map((node) => node.logicalId),
    });
    if (!validation.valid) {
      return { ok: false, code: "validation_failed", errors: validation.errors };
    }

    const rigSpec = PodRigSpecSchema.normalize(raw as Record<string, unknown>);
    const preflight = await preflightValidatedSpec(rigSpec, {
      host: this.deps.host,
      rigRoot,
      cwdOverride: opts?.cwdOverride,
      fsOps: this.deps.fsOps,
      skillsRoot: this.resolveSkillsRoot(), ...this.catalogJudge(),
      ...this.systemWorldResolutionContext(),
      rigNameOverride: targetRig?.rig.name,
      inheritedPermissionPolicy: this.inheritedPermissionPolicy(opts?.targetRigId),
      exec: this.deps.exec, probeSeatRuntime: this.deps.probeSeatRuntime,
      claudeActivityAssets: this.deps.claudeActivityAssets, // §6: restore main's activity-hook asset threading
    });
    if (!preflight.ready) {
      return { ok: false, code: "preflight_failed", errors: preflight.errors, warnings: preflight.warnings };
    }

    const admitted = await this.admitNewSeats(rigSpec, targetRig?.rig.name, opts?.admitSeats);
    if (!admitted.ok) return admitted;
    return this.materializeValidatedSpec(rigSpec, rigRoot, preflight.warnings, {
      ...(opts?.targetRigId !== undefined ? { targetRigId: opts.targetRigId } : {}),
      ...(opts?.suppressSummaryEvent !== undefined ? { suppressSummaryEvent: opts.suppressSummaryEvent } : {}),
      ...(opts?.cwdOverride !== undefined ? { cwdOverride: opts.cwdOverride } : {}),
      ...(admitted.tasks ? { memberTasks: admitted.tasks } : {}),
    });
  }

  /**
   * workspaces-gy8r: admit every member a spec adds to an EXISTING rig (targetRigName set) through the door's admission, before anything is
   * created. A new rig's base seats are not admitted here (reported, PR-C). With no admission passed, no task is recorded and the core's guard
   * refuses task_required: the refusal lives in one place.
   */
  private async admitNewSeats(
    rigSpec: PodRigSpec,
    targetRigName: string | undefined,
    admit: AdmitNewSeats | undefined,
  ): Promise<{ ok: true; tasks?: AdmittedSeatTasks } | { ok: false; code: SeatAdmissionRefusalCode; message: string }> {
    if (targetRigName === undefined || admit === undefined) return { ok: true };
    const seats: TaskSeat[] = rigSpec.pods.flatMap((pod) => pod.members.map((member) => ({
      rigName: targetRigName,
      logicalId: qualifyLogicalId(pod.id, member.id),
      sessionName: deriveCanonicalSessionName(pod.id, member.id, targetRigName),
    })));
    const verdict = await admit(seats);
    if (!verdict.admitted) return { ok: false, code: verdict.code, message: verdict.message };
    return { ok: true, tasks: verdict.tasks };
  }

  /**
   * materialize CORE (OPR.0.3.3.24): the persistence body of materialize, taking
   * an already-parsed + validated + preflighted PodRigSpec. Creates pods +
   * member nodes (via the create-node primitive) + edges + events in one
   * transaction. Parse/validate/preflight is the caller's separable front-end
   * (materialize() for YAML; expand/add_member build + validate a structured
   * spec). This is the cut that lets `expand` drop its synthetic-spec hack and
   * `add_member` reuse the exact create path — create+launch only, no identity
   * migration.
   */
  async materializeValidatedSpec(
    rigSpec: PodRigSpec,
    rigRoot: string,
    preflightWarnings: string[],
    opts?: {
      targetRigId?: RigId;
      suppressSummaryEvent?: boolean;
      cwdOverride?: string;
      /** S9: ordinary member growth targets this already-persisted pod. */
      existingPodNamespace?: string;
      /** workspaces-gy8r: the task each new member was admitted for, by logical id, recorded on its node (nodes.task_ref). A node added to an
       *  existing rig (targetRigId) must have one: the core refuses task_required otherwise, so a door that forgets the gate fails closed. */
      memberTasks?: AdmittedSeatTasks;
    },
  ): Promise<MaterializeOutcome> {
    const persistedEvents: Array<ReturnType<EventBus["persistWithinTransaction"]>> = [];
    const nodeResults: Array<{ logicalId: LogicalId; status: "materialized" }> = [];

    // workspaces-gy8r invariant (Jim, 2026-11-30: "a seat cannot exist unless it is represented in a task"): every node added to an EXISTING rig
    // carries the task it was admitted for. A new rig's base seats are reported, not admitted (PR-C prompts about them).
    if (opts?.targetRigId) {
      const unadmitted = rigSpec.pods.flatMap((pod) => pod.members.map((member) => qualifyLogicalId(pod.id, member.id)))
        .filter((logicalId) => !opts.memberTasks?.has(logicalId));
      if (unadmitted.length > 0) {
        return { ok: false, code: "task_required", message: `No admitted task for ${unadmitted.join(", ")}: a seat added to an existing rig names the open task it is for (--task). Nothing was created.` };
      }
    }

    // S5b running-name guard (OPR.0.5.4.11) — CREATE branch only: an expansion
    // (targetRigId) adds to an existing rig and never mints a name, so the
    // guard must not fire there.
    if (!opts?.targetRigId) {
      const nameGuard = checkRunningNameGuard({
        findRigsByName: (n) => this.deps.rigRepo.findRigsByName(n),
        countRunningSessions: makeRunningSessionCounter(this.db, this.deps.inventory, lifecycleHeldOf(this.deps.tmuxAdapter)),
      }, rigSpec.name);
      if (!nameGuard.ok) return nameGuard;
    }

    try {
      let materializedRigId: RigId | null = opts?.targetRigId ?? null;
      const tx = this.db.transaction(() => {
        if (!materializedRigId) {
          const rig = this.deps.rigRepo.createRig(rigSpec.name);
          materializedRigId = rig.id;
          persistedEvents.push(this.deps.eventBus.persistWithinTransaction({ type: "rig.created", rigId: materializedRigId }));
        }

        // PL-007: persist the rig's typed workspace block when declared.
        if (rigSpec.workspace) {
          this.deps.rigRepo.setRigWorkspace(materializedRigId, rigSpec.workspace);
        }
        // #25: the Claude managed-block destination is rig-row state (both persist sites).
        if (rigSpec.managedBlocks?.["claude-code"]) {
          this.deps.rigRepo.setRigClaudeManagedBlockFile(materializedRigId, rigSpec.managedBlocks["claude-code"]);
        }

        // OPR.0.4.8.3 Seam B: persist the rig-level permission_policy REF (raw, like role) —
        // this is ONE of TWO rig-persist sites (materializeValidatedSpec + instantiate); missing
        // either drops the rig ref on that path (map correction, independently verified).
        // Guard-F1: the RESOLVED rig attachment persists too (declaringDir = THIS rigRoot,
        // the original declaring RigSpec dir) — restart-complete for organic seats,
        // add-member under a different root, and successor continuity. STRICT (load-bearing).
        if (rigSpec.permissionPolicy) {
          this.deps.rigRepo.setRigPermissionPolicy(materializedRigId, rigSpec.permissionPolicy);
          const rigAttachment = resolvePermissionPolicyAttachment(rigSpec.permissionPolicy, rigRoot, {
            readFile: (p) => this.deps.fsOps.readFile(p),
          });
          this.deps.rigRepo.setRigPolicyProvenance(materializedRigId, {
            origin: rigAttachment.origin,
            resolvedTarget: rigAttachment.resolvedTarget ?? null,
            declaringDir: rigAttachment.origin === "custom" ? rigRoot : null,
            launchPosture: rigAttachment.launchPosture,
          });
        }

        const currentRig = this.deps.rigRepo.getRig(materializedRigId)!;
        const logicalIdToNodeId = new Map(currentRig.nodes.map((node) => [node.logicalId, node.id]));
        const existingPodIds = new Set(
          currentRig.nodes
            .map((node) => node.logicalId.includes(".") ? node.logicalId.split(".")[0]! : null)
            .filter((value): value is string => value !== null),
        );

        for (const pod of rigSpec.pods) {
          if (existingPodIds.has(pod.id) && opts?.existingPodNamespace !== pod.id) {
            throw { code: "materialize_conflict", message: `Pod id '${pod.id}' already exists in rig '${currentRig.rig.name}'` };
          }
          for (const member of pod.members) {
            const qualifiedId = qualifyLogicalId(pod.id, member.id);
            if (logicalIdToNodeId.has(qualifiedId)) {
              throw { code: "materialize_conflict", message: `Logical ID '${qualifiedId}' already exists in rig '${currentRig.rig.name}'` };
            }
          }
        }

        const podIdMap: Record<string, string> = {};
        for (const pod of rigSpec.pods) {
          const existingPod = opts?.existingPodNamespace === pod.id
            ? this.deps.podRepo.getPodByNamespace(materializedRigId, pod.id)
            : null;
          if (opts?.existingPodNamespace === pod.id && !existingPod) {
            throw { code: "materialize_conflict", message: `Existing pod '${pod.id}' not found in rig '${currentRig.rig.name}'` };
          }
          const podRecord = existingPod ?? this.deps.podRepo.createPod(
            materializedRigId,
            pod.id,
            pod.label,
            {
              summary: pod.summary,
              continuityPolicyJson: pod.continuityPolicy ? JSON.stringify(pod.continuityPolicy) : undefined,
            },
          );
          podIdMap[pod.id] = podRecord.id;
          if (!existingPod) {
            persistedEvents.push(this.deps.eventBus.persistWithinTransaction({
              type: "pod.created",
              rigId: materializedRigId,
              podId: podRecord.id,
              namespace: podRecord.namespace,
              label: pod.label,
            }));
          }

          for (const member of pod.members) {
            const qualifiedId = qualifyLogicalId(pod.id, member.id);
            const { node, event } = this.createMemberNode({
              rigId: materializedRigId,
              qualifiedId,
              member,
              podId: podRecord.id,
              rigRoot,
              cwdOverride: opts?.cwdOverride,
              ...(opts?.memberTasks?.has(qualifiedId) ? { taskRef: opts.memberTasks.get(qualifiedId)! } : {}),
            });
            logicalIdToNodeId.set(qualifiedId, node.id);
            // Seam B R2: restart-stable provenance persists AT MATERIALIZE (a
            // materialized-but-never-launched seat must still restore its posture).
            // R2 HIGH-1: expansion into an EXISTING rig materializes through a SYNTHETIC
            // fragment with no rig-level ref — a ref-less member must inherit the
            // PERSISTED target-rig attachment (original declaring dir), never lose it.
            const materializeAttachment = this.resolveMemberPolicyAttachment(member.permissionPolicy, rigSpec.permissionPolicy, rigRoot);
            if (materializeAttachment) {
              this.persistNodePolicyProvenanceStrict(node.id, materializeAttachment);
            } else if (opts?.targetRigId) {
              const rigProv = this.deps.rigRepo.getRigPolicyProvenance(materializedRigId);
              if (rigProv) {
                this.deps.rigRepo.setNodePolicyProvenance(node.id, {
                  origin: rigProv.origin,
                  resolvedTarget: rigProv.resolvedTarget,
                  declaringDir: rigProv.declaringDir,
                  launchPosture: rigProv.launchPosture,
                });
              }
            }
            nodeResults.push({ logicalId: qualifiedId, status: "materialized" });
            persistedEvents.push(event);
          }
        }

        for (const pod of rigSpec.pods) {
          for (const edge of pod.edges) {
            const fromId = logicalIdToNodeId.get(qualifyLogicalId(pod.id, edge.from));
            const toId = logicalIdToNodeId.get(qualifyLogicalId(pod.id, edge.to));
            if (!fromId || !toId) {
              throw { code: "materialize_conflict", message: `Pod-local edge references missing node: ${pod.id}.${edge.from} -> ${pod.id}.${edge.to}` };
            }
            this.deps.rigRepo.addEdge(materializedRigId, fromId, toId, edge.kind);
          }
        }

        for (const edge of rigSpec.edges) {
          const fromId = logicalIdToNodeId.get(mintLogicalId(edge.from));
          const toId = logicalIdToNodeId.get(mintLogicalId(edge.to));
          if (!fromId || !toId) {
            throw { code: "materialize_conflict", message: `Cross-pod edge references missing node: ${edge.from} -> ${edge.to}` };
          }
          this.deps.rigRepo.addEdge(materializedRigId, fromId, toId, edge.kind);
        }

        persistedEvents.push(this.deps.eventBus.persistWithinTransaction({
          type: "topology.roster_recorded",
          rigId: materializedRigId,
          intendedNodeIds: [...logicalIdToNodeId.values()],
          source: "materialized_topology",
        }));

        if (!opts?.suppressSummaryEvent) {
          persistedEvents.push(this.deps.eventBus.persistWithinTransaction({
            type: "rig.imported",
            rigId: materializedRigId,
            specName: rigSpec.name,
            specVersion: rigSpec.version,
          }));
        }
      });

      tx();
      for (const event of persistedEvents) {
        this.deps.eventBus.notifySubscribers(event);
      }

      // OPR.0.5.3.6 — install the spec's shipped topology chain-file defaults
      // under topology.root (copy-if-absent: earned context is never
      // overwritten). Best-effort AFTER the persistence tx: a rig never fails
      // to materialize over a defaults copy, but failures are surfaced as
      // named warnings, never swallowed.
      if (this.deps.topologyRootResolver && !opts?.existingPodNamespace) {
        const defaults = installTopologyDefaults({
          specDir: rigRoot,
          rigName: rigSpec.name,
          podIds: rigSpec.pods.map((pod) => pod.id),
          topologyRoot: this.deps.topologyRootResolver(),
        });
        for (const f of defaults.failed) {
          preflightWarnings.push(`topology-defaults: could not install ${f.path}: ${f.error}`);
        }
      }

      if (!materializedRigId) throw new Error("materialize: the transaction left no rig id");
      return {
        ok: true,
        result: {
          rigId: materializedRigId,
          specName: rigSpec.name,
          specVersion: rigSpec.version,
          nodes: nodeResults,
          warnings: preflightWarnings,
        },
      };
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && "message" in err) {
        const typed = err as { code: string; message: string };
        if (typed.code === "materialize_conflict") {
          return { ok: false, code: "materialize_conflict", message: typed.message };
        }
      }
      return { ok: false, code: "materialize_error", message: err instanceof Error ? err.message : String(err) };
    }
  }

  async launchMaterialized(
    rigSpecYaml: string,
    rigRoot: string,
    targetRigId: RigId,
  ): Promise<LaunchMaterializedOutcome> {
    let raw: unknown;
    try {
      raw = PodRigSpecCodec.parse(rigSpecYaml);
    } catch (err) {
      return { ok: false, code: "validation_failed", errors: [(err as Error).message] };
    }
    const unprojected = unprojectedProjectRigError(raw);
    if (unprojected) return { ok: false, code: "validation_failed", errors: [unprojected] };

    const targetRig = this.deps.rigRepo.getRig(targetRigId);
    if (!targetRig) {
      return { ok: false, code: "target_rig_not_found", message: `Rig "${targetRigId}" not found` };
    }

    const validation = PodRigSpecSchema.validate(raw, {
      externalQualifiedIds: targetRig.nodes.map((node) => node.logicalId),
    });
    if (!validation.valid) {
      return { ok: false, code: "validation_failed", errors: validation.errors };
    }

    const rigSpec = PodRigSpecSchema.normalize(raw as Record<string, unknown>);
    return this.launchValidatedSpec(rigSpec, rigRoot, targetRigId);
  }

  /**
   * launch CORE (OPR.0.3.3.24): given an already-parsed+validated spec whose
   * nodes are already materialized, compute launch order and bring each node
   * live via the launch-binding primitive. Extracted from launchMaterialized so
   * `expand` (and the add_member op) launch a structured spec WITHOUT a YAML
   * round-trip; launchMaterialized(yaml) is the parse/validate/normalize front
   * over it. Behaviour identical (loop body relocated verbatim).
   */
  async launchValidatedSpec(
    rigSpec: PodRigSpec,
    rigRoot: string,
    targetRigId: RigId,
    cwdOverride?: string,
  ): Promise<LaunchMaterializedOutcome> {
    const launchOrder = this.computePodLaunchOrder(rigSpec);
    const podWarnings: string[] = [];
    const nodeResults: LaunchMaterializedNodeResult[] = [];

    for (const logicalId of launchOrder) {
      const memberContext = this.findMemberContext(rigSpec, logicalId);
      if (!memberContext) {
        nodeResults.push({
          logicalId,
          nodeId: "",
          status: "failed",
          error: `Unable to resolve member definition for "${logicalId}"`,
        });
        continue;
      }

      const node = this.deps.rigRepo.getRig(targetRigId)?.nodes.find((entry) => entry.logicalId === logicalId);
      if (!node) {
        nodeResults.push({
          logicalId,
          nodeId: "",
          status: "failed",
          error: `Node "${logicalId}" not found after materialization`,
        });
        continue;
      }

      const launched = await this.launchBinding({
        rigId: targetRigId,
        rigSpec,
        rigRoot,
        pod: memberContext.pod,
        member: memberContext.member,
        qualifiedId: logicalId,
        nodeId: node.id,
        cwdOverride,
      });

      if (launched.warnings?.length) {
        podWarnings.push(...launched.warnings);
      }

      nodeResults.push({
        logicalId,
        nodeId: node.id,
        status: launched.status,
        error: launched.error,
        sessionName: launched.sessionName,
      });
    }

    return {
      ok: true,
      result: {
        nodes: nodeResults,
        warnings: podWarnings.length > 0 ? podWarnings : undefined,
      },
    };
  }

  /**
   * add_member converge op (OPR.0.3.3.24): add a single MEMBER to an EXISTING
   * pod in a live rig. S9 makes this the ordinary-growth front over the same
   * materializeValidatedSpec + launchValidatedSpec effect ingress used by pod
   * expansion; this method owns validation and result shaping, not a sibling
   * create/launch transaction.
   *
   * Identity-migration-FREE: the new node mints a fresh node id + fresh logical
   * id + fresh `@rigged_*` at launch; no existing seat's logical id,
   * continuity_state, queue routing, or session is re-keyed. This is the
   * source-visible fault line that lets add_member ship while move/fork wait for
   * the 0.4.0 identity stack.
   *
   * It resolves the EXISTING pod's DB id via `podRepo.getPodByNamespace`, then
   * explicitly tells the shared materializer to reuse that pod. The pod-exists
   * guard is lifted only for this named target; the per-member duplicate-logical-
   * id guard is KEPT (AC-3).
   */
  async addMemberToPod(
    rigId: RigId,
    podNamespace: string,
    memberFragment: Record<string, unknown>,
    rigRoot: string,
    opts: {
      cwdOverride?: string;
      edges?: Array<{ from: string; to: string; kind: string }>;
      cultureFile?: string;
      /** workspaces-gy8r: the add_member gate, required: every seat added to an existing rig is admitted for its task (the core refuses one
       *  with none). convergeOp, the only production caller (seat-creation census), passes the configured admission. */
      admit: (seat: TaskSeat) => Promise<SeatAdmissionVerdict>;
    },
  ): Promise<AddMemberOutcome> {
    // 1. Resolve the rig.
    const rig = this.deps.rigRepo.getRig(rigId);
    if (!rig) {
      return { ok: false, code: "rig_not_found", message: `Rig "${rigId}" not found.` };
    }

    // 2. Resolve the EXISTING pod's DB id via getPodByNamespace (the corrected
    // pod-id source — NOT a pre-computed namespace->podId map). Honest not-found
    // with the available namespaces so the caller can correct the handle.
    const pod = this.deps.podRepo.getPodByNamespace(rigId, podNamespace);
    if (!pod) {
      const available = this.deps.podRepo.getPodsForRig(rigId).map((p) => p.namespace);
      const hint = available.length > 0 ? available.join(", ") : "(none)";
      return {
        ok: false,
        code: "pod_not_found",
        message: `Pod "${podNamespace}" not found in rig "${rig.rig.name}". Existing pods: ${hint}. Check the namespace, or add a new pod with \`rig expand\`.`,
      };
    }

    // 2b. The rig's own culture file. The rig record does not store it and the synthetic spec below is
    // not the rig's spec, so without this an added seat gets the OpenRig culture floor but never the rig's
    // CULTURE.md. The operator names it explicitly (`rig add --culture`); absent changes nothing. It is
    // resolved exactly as a launch resolves it (path.resolve(rigRoot, file): relative to the rig root, or
    // absolute) and must exist, so a typo fails here, before any seat is created, instead of surfacing as
    // a required startup file that fails after the seat exists.
    let cultureFile: string | undefined;
    if (opts.cultureFile !== undefined) {
      if (typeof opts.cultureFile !== "string" || opts.cultureFile.trim() === "") {
        return { ok: false, code: "validation_failed", errors: ["cultureFile: must be a non-empty string (a path to the rig's culture file)"] };
      }
      cultureFile = opts.cultureFile;
      // workspaces-o9o.52: `shipped:<relative>` resolves in the running install's specs folder and must stay inside it.
      const cultureTarget = resolveCultureFileWith(this.deps.fsOps.guardedRead, cultureFile, rigRoot);
      if (!cultureTarget.ok) return { ok: false, code: "validation_failed", errors: [cultureTarget.message] };
      const resolvedCulture = cultureTarget.shipped ? cultureTarget.absolutePath : nodePath.resolve(rigRoot, cultureFile);
      if (!this.deps.fsOps.exists(resolvedCulture)) {
        return { ok: false, code: "validation_failed", errors: [`culture file "${cultureFile}" not found (looked at ${resolvedCulture}); pass a path relative to the rig root (--rig-root) or an absolute path`] };
      }
      // Existing is not enough, and neither is readable: the file's content is injected into the new seat's
      // startup context, so it must be a single-link regular file of bounded size that the daemon opened
      // once (culture-file-guard.ts), refused here, before any seat exists. TRUST BOUNDARY: the API caller
      // is trusted, there is no folder allowlist; this guards against accidents and swaps, not a hostile caller.
      const checked = checkCultureFileWith(this.deps.fsOps.guardedRead, cultureFile, resolvedCulture);
      if (!checked.ok) {
        return { ok: false, code: "validation_failed", errors: [checked.message] };
      }
    }

    // 3. Build a minimal one-pod-one-member raw spec around the EXISTING pod so
    // the new member runs the SAME validate + preflight the materialize front
    // does — without a whole-rig spec or a YAML round-trip. The member fragment
    // is embedded raw (spec snake_case shape, as expand's structured path emits);
    // validate/normalize is the type gate.
    const rawSpec: Record<string, unknown> = {
      version: "0.2",
      name: rig.rig.name,
      pods: [{ id: podNamespace, label: pod.label, members: [memberFragment], edges: [] }],
      edges: [],
    };
    // A relative culture path rides the spec's own culture_file, so the schema's safe-path rule (no
    // traversal) applies. An absolute one is not a legal culture_file in a spec (specs are portable), so it
    // is set on the normalized spec below; it was existence-checked above and resolves as a launch does.
    const absoluteCulture = cultureFile !== undefined && nodePath.isAbsolute(cultureFile);
    if (cultureFile !== undefined && !absoluteCulture) rawSpec["culture_file"] = cultureFile;

    // 4. Validate + normalize. externalQualifiedIds is the existing rig's node
    // set (matches the materialize front; used for cross-pod edge resolution).
    const validation = PodRigSpecSchema.validate(rawSpec, {
      externalQualifiedIds: rig.nodes.map((node) => node.logicalId),
    });
    if (!validation.valid) {
      return { ok: false, code: "validation_failed", errors: validation.errors };
    }
    const rigSpec = PodRigSpecSchema.normalize(rawSpec);
    if (absoluteCulture) rigSpec.cultureFile = cultureFile;
    const member = rigSpec.pods[0]!.members[0]!;
    const qualifiedId = qualifyLogicalId(podNamespace, member.id);

    // 5. KEEP the per-member duplicate-logical-id guard (AC-3). The pod-exists
    // guard is lifted (we are adding to a live pod on purpose), but minting a
    // colliding logical id would be a real seat collision — reject it honestly.
    // (validate's externalQualifiedIds only resolves edge targets; it does NOT
    // reject a member colliding with an existing node, so this guard is load-bearing.)
    if (rig.nodes.some((node) => node.logicalId === qualifiedId)) {
      return {
        ok: false,
        code: "member_conflict",
        message: `Member "${qualifiedId}" already exists in rig "${rig.rig.name}". Pick a different member id, or remove the existing seat first.`,
      };
    }

    // 5b. workspaces-gy8r: admit the seat for its task before anything is created or preflighted. A refusal creates nothing.
    const verdict = await opts.admit({
      rigName: rig.rig.name,
      logicalId: qualifiedId,
      sessionName: deriveCanonicalSessionName(podNamespace, member.id, rig.rig.name),
    });
    if (!verdict.admitted) return { ok: false, code: verdict.code, message: verdict.message };
    const admittedTask = verdict.task;

    // 6. Preflight the new member on the normalized spec (same checks the
    // materialize front runs, via the core, using this adapter's fsOps).
    // rigNameOverride suppresses the rig-name-collision check (we are appending
    // to an existing rig, exactly like expand's structured path).
    const preflight = await preflightValidatedSpec(rigSpec, {
      host: this.deps.host,
      rigRoot,
      cwdOverride: opts.cwdOverride,
      fsOps: this.deps.fsOps,
      skillsRoot: this.resolveSkillsRoot(), ...this.catalogJudge(),
      ...this.systemWorldResolutionContext(),
      rigNameOverride: rig.rig.name,
      inheritedPermissionPolicy: this.inheritedPermissionPolicy(rigId),
      exec: this.deps.exec, probeSeatRuntime: this.deps.probeSeatRuntime,
    });
    if (!preflight.ready) {
      return { ok: false, code: "preflight_failed", errors: preflight.errors, warnings: preflight.warnings };
    }

    // 7. Validate + resolve any declared pod-local edges BEFORE creating the
    // node, so a bad edge fails fast with no orphan seat. Two honest failure
    // classes: (a) DECLARATION validity (non-array / empty fields / a kind
    // outside the canonical VALID_EDGE_KINDS - mirrors the rigspec pod-local
    // edge contract, NOT a second looser path) -> validation_failed; (b) live
    // ENDPOINT resolution against the new member + existing pod-mates ->
    // edge_unresolved. Edges carry NO runtime behavior yet (the edge-runtime
    // fence); we persist the declared graph so it is NOT silently dropped (FM2).
    const rawEdges = opts.edges;
    if (rawEdges !== undefined && rawEdges !== null && !Array.isArray(rawEdges)) {
      return { ok: false, code: "validation_failed", errors: ["edges: must be an array of { from, to, kind }"] };
    }
    const declaredEdges = Array.isArray(rawEdges) ? rawEdges : [];
    const edgeErrors: string[] = [];
    declaredEdges.forEach((edge, i) => {
      if (typeof edge?.from !== "string" || typeof edge?.to !== "string" || typeof edge?.kind !== "string"
        || edge.from.trim() === "" || edge.to.trim() === "" || edge.kind.trim() === "") {
        edgeErrors.push(`edges[${i}]: from, to, and kind are required non-empty strings`);
        return;
      }
      if (!VALID_EDGE_KINDS.has(edge.kind)) {
        edgeErrors.push(`edges[${i}].kind: must be one of ${[...VALID_EDGE_KINDS].join(", ")} (got "${edge.kind}")`);
      }
    });
    if (edgeErrors.length > 0) {
      return { ok: false, code: "validation_failed", errors: edgeErrors };
    }
    const knownLogicalIds = new Set<string>([...rig.nodes.map((node) => node.logicalId), qualifiedId]);
    const resolvedEdges: Array<{ from: string; to: string; kind: string }> = [];
    for (const edge of declaredEdges) {
      const from = qualifyLogicalId(podNamespace, edge.from);
      const to = qualifyLogicalId(podNamespace, edge.to);
      if (!knownLogicalIds.has(from) || !knownLogicalIds.has(to)) {
        const missing = !knownLogicalIds.has(from) ? from : to;
        return { ok: false, code: "edge_unresolved", message: `Pod-local edge references "${missing}", which is neither the new member "${qualifiedId}" nor an existing seat in rig "${rig.rig.name}". Use member ids within pod "${podNamespace}".` };
      }
      resolvedEdges.push({ from, to, kind: edge.kind });
    }

    // 8. Feed the already-validated member and edges to the ONE creation
    // effect. Pod-local edges may name existing pod-mates, so they are checked
    // above against the live topology, then attached after schema validation.
    rigSpec.pods[0]!.edges = declaredEdges;
    const materialized = await this.materializeValidatedSpec(rigSpec, rigRoot, preflight.warnings, {
      targetRigId: rigId,
      suppressSummaryEvent: true,
      cwdOverride: opts.cwdOverride,
      existingPodNamespace: podNamespace,
      memberTasks: new Map([[qualifiedId, admittedTask]]),
    });
    if (!materialized.ok) {
      const message = "message" in materialized
        ? materialized.message
        : "errors" in materialized
          ? materialized.errors.join("; ")
          : "member materialization failed";
      if (materialized.code === "materialize_conflict") {
        return { ok: false, code: "member_conflict", message };
      }
      return { ok: false, code: "materialize_error", message };
    }

    // 9. The shared launch effect owns startup projection + delivery +
    // readiness + `@rigged_*` for both expansion and ordinary growth.
    const launchOutcome = await this.launchValidatedSpec(rigSpec, rigRoot, rigId, opts.cwdOverride);
    if (!launchOutcome.ok) {
      const message = "message" in launchOutcome
        ? launchOutcome.message
        : "errors" in launchOutcome
          ? launchOutcome.errors.join("; ")
          : "member launch failed";
      return { ok: false, code: "materialize_error", message };
    }
    const launched = launchOutcome.result.nodes.find((node) => node.logicalId === qualifiedId);
    if (!launched) {
      return { ok: false, code: "materialize_error", message: `No launch outcome returned for member "${qualifiedId}".` };
    }

    return {
      ok: true,
      result: {
        podId: pod.id,
        podNamespace,
        node: {
          logicalId: qualifiedId,
          nodeId: launched.nodeId,
          status: launched.status,
          error: launched.error,
          sessionName: launched.sessionName,
        },
        edges: resolvedEdges,
        // workspaces-th5v: a cutover (rig remove, then rig add with another runtime or agent) is told at once that its rig's
        // recorded spec still declares the old identity, and the routes that let the seat launch fresh again.
        warnings: [...(materialized.result.warnings ?? []), ...(launchOutcome.result.warnings ?? []), ...cutoverNotes(this.cutoverNote(rigId, mintNodeId(launched.nodeId)))],
      },
    };
  }

  /** Recover the legacy gap where projection failed before startup context was
   * persisted. This is an explicit first-start retry, never a resume/fresh fallback.
   * The operator supplies the original member source after exiting and cleaning
   * the failed shell. Existing validation, projection and startup delivery own all
   * effects; no node, history, token or startup-context row is fabricated here. */
  async retryFirstStart(rigId: RigId, nodeId: NodeId, memberFragment: Record<string, unknown>, rigRoot: string): Promise<
    { ok: false; code: string; message: string } |
    { ok: true; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; status: "launched"; sessionName?: SessionName; warnings?: string[] }
  > {
    const guard = this.deps.tmuxAdapter?.deliveryGuard;
    if (guard && !guard.ownsLifecycle(nodeId)) {
      return guard.lifecycle([nodeId], () => this.retryFirstStart(rigId, nodeId, memberFragment, rigRoot));
    }
    const refuse = (message: string) => ({ ok: false as const, code: "first_start_retry_refused", message });
    const rig = this.deps.rigRepo.getRig(rigId);
    const node = rig?.nodes.find(n => n.id === nodeId);
    const podRow = node && this.deps.podRepo.getPodsForRig(rigId).find(p => p.id === node.podId);
    if (!rig || !node || !podRow || node.runtime === "terminal") return refuse("Retry requires an existing agent member in a pod.");
    if (!nodePath.isAbsolute(rigRoot)) return refuse("Supply the original absolute --rig-root for agent resolution.");

    const eligible = (): string | undefined => {
      const current = this.deps.rigRepo.getRig(rigId)?.nodes.find(n => n.id === nodeId);
      if (!current || JSON.stringify(current) !== JSON.stringify(node)) return "Seat changed during recovery checks; inspect it before retrying.";
      if (this.deps.sessionRecords.bindingOf(nodeId)) return "Seat is still bound. Exit the failed shell, then use rig seat clean; retry never stops a process.";
      if (this.db.prepare("SELECT 1 FROM node_startup_context WHERE node_id = ?").get(nodeId)) return "Startup context already exists; use the ordinary seat lifecycle commands.";
      const sessions = this.deps.sessionRecords.sessionsOfRig(rigId).filter(s => s.nodeId === nodeId);
      if (sessions.length === 0 || sessions.some(s => s.status !== "exited" || s.startupStatus !== "failed" || s.origin !== "launched" || s.resumeToken)) {
        return "Every prior session must be an exited, failed first start with no native resume token.";
      }
      if (this.db.prepare("SELECT 1 FROM occupant_tenures WHERE node_id = ? AND native_session_id_at_boot IS NOT NULL").get(nodeId)
        || this.db.prepare("SELECT 1 FROM applied_launch_observations a JOIN occupant_tenures t USING (generation_uuid) WHERE t.node_id = ?").get(nodeId)) {
        return "A native identity or applied launch was recorded; first-start retry cannot replace it.";
      }
      const events = this.deps.eventBus.eventLog.nodeEventsNewestFirst(nodeId, ["node.startup_ready", "node.startup_failed"]).reverse(); // oldest first
      if (events.some(e => e.type === "node.startup_ready")) return "This seat previously reached startup readiness.";
      // Old producers have no structured phase field. Admit only their exact
      // projection-failure prefixes, which precede launchHarness in startNode.
      try {
        const failures = events.map(e => JSON.parse(e.payload) as { sessionId?: string; error?: string });
        if (sessions.some(s => {
          const last = failures.filter(f => f.sessionId === s.id).at(-1);
          return !last || typeof last.error !== "string" || !/^Projection (failed for |error: )/.test(last.error);
        })) return "Retained events do not prove projection failed before native launch for every session.";
      } catch { return "Retained startup failure evidence is unreadable."; }
    };
    const initialRefusal = eligible();
    if (initialRefusal) return refuse(initialRefusal);

    const retainedFields = new Set(["id", "label", "agent_ref", "profile", "runtime", "model", "effort", "remote_control", "ask_in_modal", "code_mode", "claude_config_dir", "cwd", "role", "codex_config_profile", "permission_policy", "restore_policy", "pda", "env_passthrough", "model_overrides", "pi"]);
    if (Object.keys(memberFragment).some(key => !retainedFields.has(key))) return refuse("Retry accepts only retained member fields; topology and startup overrides require a separate change.");
    const rawSpec = { version: "0.2", name: rig.rig.name, pods: [{ id: podRow.namespace, label: podRow.label, members: [memberFragment], edges: [] }], edges: [] };
    const validation = PodRigSpecSchema.validate(rawSpec);
    if (!validation.valid) return refuse(validation.errors.join("; "));
    const rigSpec = PodRigSpecSchema.normalize(rawSpec);
    const pod = rigSpec.pods[0]!;
    const member = pod.members[0]!;
    // These overrides were not retained on the old node. Refuse to guess them or
    // introduce new startup/session-source behavior in a recovery request.
    // OF-45: a damaged saved session source is not "no source": the seat may have been declared fork/rebuild/agent_image,
    // and a fresh relaunch without it would silently change the seat. Refuse until the row is repaired.
    if (node.sessionSourceUnreadable) {
      return refuse(`First-start retry refused: this seat's saved session source is damaged (${node.sessionSourceUnreadable}), so it cannot be known whether the seat declared one. Repair the row first.`);
    }
    if (member.startup || member.starterRef || member.sessionSource || member.compactionStrategy || member.mechanic || node.sessionSource) {
      return refuse("First-start retry does not accept unretained member startup, continuity or session-source overrides.");
    }
    const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
    if (qualifyLogicalId(pod.id, member.id) !== node.logicalId || !same(member.agentRef, node.agentRef) || !same(member.profile, node.profile)
      || !same(member.runtime, node.runtime) || !same(member.role, node.role) || !same(member.label, node.label) || !same(member.codexConfigProfile, node.codexConfigProfile)
      || !same(member.permissionPolicy, node.permissionPolicy)
      // A retry relaunches the seat from this member; one that dropped or added remote_control would
      // silently rewrite the persisted declaration, so it must agree with the retained seat.
      || (member.remoteControl === true) !== (node.remoteControl === true)
      // The same for ask_in_modal: a retry must not silently add or drop the seat's guard.
      || (member.askInModal === true) !== (node.askInModal === true)
      // And for code_mode (workspaces-o9o.123): a retry must not silently start or stop the seat's Code Mode.
      || (member.codeMode === true) !== (node.codeMode === true)
      // The seat's Claude home must agree too: a retry that changed it would move the seat to another login.
      || !retainedClaudeConfigDirAgrees(member.claudeConfigDir, node.claudeConfigDir, this.deps.host.environment())
      || !retainedPdaBindingAgrees(member.pda, node)
      || JSON.stringify(member.envPassthrough ?? []) !== JSON.stringify(this.deps.rigRepo.getNodeEnvPassthrough(node.id))
      || JSON.stringify(member.modelOverrides ?? null) !== JSON.stringify(this.deps.rigRepo.getNodeModelOverrides(node.id) ?? null)
      || (member.piLinkOperatorModels === true) !== this.deps.rigRepo.getNodeLinkOperatorModels(node.id)) return refuse("Member source disagrees with the retained seat identity or policy.");
    const resolved = resolveAgentRef(member.agentRef, rigRoot, this.deps.fsOps);
    if (!resolved.ok) return refuse(agentRefFailureMessage(resolved));
    if (!node.resolvedSpecHash || resolved.resolved.hash !== node.resolvedSpecHash) return refuse("Agent source hash differs from the failed first start.");
    const config = this.resolveMemberConfig({ resolveResult: resolved, rigSpec, rigRoot, pod, member });
    if (!config.ok) return refuse(config.errors.join("; "));
    if (!same(config.config.model, node.model) || !same(config.config.effort, node.effort) || !same(config.config.cwd, node.cwd) || !same(config.config.restorePolicy, node.restorePolicy)) {
      return refuse("Resolved model, effort, cwd or restore policy differs from the failed first start.");
    }
    const preflight = await preflightValidatedSpec(rigSpec, { host: this.deps.host, rigRoot, fsOps: this.deps.fsOps, skillsRoot: this.resolveSkillsRoot(), ...this.catalogJudge(),
      ...this.systemWorldResolutionContext(), rigNameOverride: rig.rig.name, inheritedPermissionPolicy: this.inheritedPermissionPolicy(rigId), exec: this.deps.exec, probeSeatRuntime: this.deps.probeSeatRuntime });
    if (!preflight.ready) return refuse(preflight.errors.join("; "));
    const names = new Set([deriveCanonicalSessionName(pod.id, member.id, rig.rig.name),
      ...this.deps.sessionRecords.sessionsOfRig(rigId).filter(s => s.nodeId === nodeId).map(s => s.sessionName)]);
    try {
      for (const name of names) {
        if ((await this.deps.tmuxAdapter?.probeSession(name))?.state !== "absent") return refuse(`Session "${name}" is live or its liveness is unknown; no retry was attempted.`);
      }
    } catch { return refuse("Session liveness could not be determined; no retry was attempted."); }
    const finalRefusal = eligible();
    if (finalRefusal) return refuse(finalRefusal);
    const result = await this.launchExistingAgentMember({ rigId, nodeId, qualifiedId: node.logicalId, rigSpec, rigRoot, pod, member,
      resolveResult: resolved, configResult: config });
    if (result.status !== "launched") return { ok: false, code: result.status, message: result.error ?? "First-start retry did not reach readiness." };
    return { ok: true, rigId, nodeId, logicalId: node.logicalId, status: "launched", sessionName: result.sessionName, warnings: result.warnings };
  }

  async instantiate(rigSpecYaml: string, rigRoot: string, opts?: { nonInterruptive?: boolean; cwdOverride?: string; installRoot?: string; specSourcePath?: string; force?: boolean; replaceGoneGeneration?: boolean; prelaunchHook?: (rigId: RigId, replacedRigIds: readonly RigId[]) => Promise<{ ok: true; rollback?: () => Promise<void> } | { ok: false; code: string; message: string; retainRig?: boolean }> }): Promise<InstantiateOutcome> {
    // #141: while an import may archive a stopped same-name generation, allow one import per rig name at
    // a time on this daemon. Otherwise two imports could each replace it, or one could archive the other's
    // in-progress replacement. Unrelated names are unaffected; an adapter that cannot probe keeps today's
    // behavior.
    let name: string | null = null;
    if (this.deps.tmuxAdapter?.probeSession) {
      try {
        const parsed = PodRigSpecCodec.parse(rigSpecYaml) as { name?: unknown };
        name = typeof parsed?.name === "string" ? parsed.name : null;
      } catch { /* the import below reports the parse error */ }
    }
    if (!name) return this.instantiateOnce(rigSpecYaml, rigRoot, opts);
    let inFlight = importsInFlight.get(this.db);
    if (!inFlight) importsInFlight.set(this.db, (inFlight = new Set()));
    if (inFlight.has(name)) {
      return { ok: false, code: "generation_unconfirmed", message: `Another import of rig "${name}" is in progress. Nothing was created; retry once it finishes.` };
    }
    inFlight.add(name);
    try {
      return await this.instantiateOnce(rigSpecYaml, rigRoot, opts);
    } finally {
      inFlight.delete(name);
    }
  }

  private async instantiateOnce(rigSpecYaml: string, rigRoot: string, opts?: { nonInterruptive?: boolean; cwdOverride?: string; installRoot?: string; specSourcePath?: string; force?: boolean; replaceGoneGeneration?: boolean; prelaunchHook?: (rigId: RigId, replacedRigIds: readonly RigId[]) => Promise<{ ok: true; rollback?: () => Promise<void> } | { ok: false; code: string; message: string; retainRig?: boolean }> }): Promise<InstantiateOutcome> {
    // 1. Parse + validate
    let rigSpec: PodRigSpec;
    try {
      const raw = PodRigSpecCodec.parse(rigSpecYaml);
      const validation = PodRigSpecSchema.validate(raw);
      if (!validation.valid) {
        return { ok: false, code: "validation_failed", errors: validation.errors };
      }
      const unprojected = unprojectedProjectRigError(raw);
      if (unprojected) return { ok: false, code: "validation_failed", errors: [unprojected] };
      rigSpec = PodRigSpecSchema.normalize(raw as Record<string, unknown>);
    } catch (err) {
      return { ok: false, code: "validation_failed", errors: [(err as Error).message] };
    }

    // 1b. S5b running-name guard (OPR.0.5.4.11) — THE rig-up path (the 08-26
    // duplicate specimen's path). Fires before preflight/create/launch: a
    // RUNNING same-name rig refuses with the teaching error and spends nothing;
    // all-stopped generations pass through (name reuse unchanged).
    const nameGuard = checkRunningNameGuard({
      findRigsByName: (n) => this.deps.rigRepo.findRigsByName(n),
      countRunningSessions: makeRunningSessionCounter(this.db, this.deps.inventory, lifecycleHeldOf(this.deps.tmuxAdapter)),
    }, rigSpec.name);
    if (!nameGuard.ok) return nameGuard;

    // 1c. pda: one pda agent is driven by one seat, across every rig of this daemon. Before preflight/create/launch, so
    // a refusal spends nothing. The same-name rigs this import will archive are not holders (they are archived in the
    // creating transaction below, under the same tmuxProbe condition). In-spec duplicates are the schema's.
    const replacedRigIds = this.deps.tmuxAdapter?.probeSession ? this.deps.rigRepo.findUnarchivedRigsByName(rigSpec.name).map((rig) => rig.id) : [];
    for (const pod of rigSpec.pods) {
      for (const member of pod.members) {
        const conflict = this.pdaBindingConflict(member.pda, { excludeRigIds: replacedRigIds });
        if (conflict) return { ok: false, code: "validation_failed", errors: [`${pod.id}.${member.id}: ${conflict}`] };
      }
    }

    // 2. Preflight
    const preflight = await rigPreflight({ host: this.deps.host, rigSpecYaml, rigRoot, cwdOverride: opts?.cwdOverride, fsOps: this.deps.fsOps, skillsRoot: this.resolveSkillsRoot(), ...this.catalogJudge(), ...this.systemWorldResolutionContext(), exec: this.deps.exec, probeSeatRuntime: this.deps.probeSeatRuntime, claudeActivityAssets: this.deps.claudeActivityAssets });
    if (!preflight.ready) {
      return { ok: false, code: "preflight_failed", errors: preflight.errors, warnings: preflight.warnings };
    }

    // 3. Compute launch order from edges (rejects cycles)
    //
    // OPR.0.3.2.22 Bug 2: this MUST run BEFORE createRig. Pre-fix, a
    // cycle in the spec left an orphan stopped-state rig record because
    // createRig had already committed before the cycle check ran. The
    // operator-facing consequence was the "ambiguous library-spec vs
    // restore-target" UX trap on the very next `rig up <builtin>` retry.
    let launchOrder: string[];
    try {
      launchOrder = this.computePodLaunchOrder(rigSpec);
    } catch (err) {
      return { ok: false, code: "cycle_error", message: (err as Error).message };
    }

    // 4. Create rig (after cycle check passes)
    // #141: an explicit YAML import replacing a same-name rig archives the prior generations once they
    // are confirmed stopped, atomically with creating the replacement, so they stop claiming its seat
    // names. A same-name generation that can't be confirmed stopped is kept, and nothing is created.
    let archivedGenerations: RigId[] = [];
    const tmuxProbe = this.deps.tmuxAdapter?.probeSession?.bind(this.deps.tmuxAdapter);
    const priorGenerations = tmuxProbe ? this.deps.rigRepo.findUnarchivedRigsByName(rigSpec.name).map((rig) => rig.id) : [];
    if (priorGenerations.length > 0 && !opts?.replaceGoneGeneration) {
      // OF-287: the running-name guard above passed a rig whose seats all lost their terminals while their rows still read
      // `running` (a crash, nobody chose to stop it). Replacing it would archive it and start new conversations: refuse,
      // and name the two ways forward. A rig that was stopped (no `running` row) is replaced as before (#196).
      const refusal = goneGenerationRefusal(this.db, this.deps.rigRepo, rigSpec.name, priorGenerations);
      if (refusal) return { ok: false, code: "generation_unconfirmed", message: refusal.message };
    }
    if (priorGenerations.length > 0) {
      const stopped = await confirmStoppedGenerations(this.db, this.deps.inventory, priorGenerations, tmuxProbe!, lifecycleHeldOf(this.deps.tmuxAdapter));
      if (!stopped.ok) {
        return {
          ok: false,
          code: "generation_unconfirmed",
          message:
            `A rig named "${rigSpec.name}" already exists (${stopped.rigId}), and OpenRig could not confirm it is stopped: ` +
            `${stopped.reason}. Nothing was created. Restore it with ${setOff(`rig up ${shellWord(rigSpec.name)}`)}, ` +
            `or archive it first with ${setOff(`rig archive ${shellWord(stopped.rigId)}`)}.`,
        };
      }
      archivedGenerations = stopped.rigIds;
    }
    // Rolling a failed replacement back brings the prior generation out of the archive. If another rig took one of its
    // pda agents meanwhile, bringing it back would make two holders: it stays archived instead, and the returned note
    // (appended to the failure message) says so and why. Check and write are one synchronous step.
    const restoreArchived = (): string => {
      const notes: string[] = [];
      for (const id of archivedGenerations) {
        const restored = this.deps.rigRepo.unarchiveRigUnlessPdaConflict(id);
        if (!restored.ok) {
          const first = restored.conflicts[0]!;
          notes.push(`The earlier generation ${id} was left archived: ${describePdaHolder(first.binding, first.holder)}`);
        }
      }
      return notes.length > 0 ? ` ${notes.join(" ")}` : "";
    };

    let rigId: RigId;
    let createdRigId: RigId | null = null;
    try {
      const create = this.db.transaction(() => {
        if (tmuxProbe) {
          // #141: apply the stopped decision only to the same-name rigs it was made for, and archive
          // only rows this import changes, so a rollback restores exactly what it archived.
          const current = this.deps.rigRepo.findUnarchivedRigsByName(rigSpec.name).map((rig) => rig.id).sort();
          if (current.join(",") !== [...priorGenerations].sort().join(",")) throw new GenerationChanged(rigSpec.name);
          for (const id of archivedGenerations) {
            if (makeRunningSessionCounter(this.db, this.deps.inventory, lifecycleHeldOf(this.deps.tmuxAdapter))(id) > 0 || !this.deps.rigRepo.archiveRig(id)) throw new GenerationChanged(rigSpec.name);
          }
        }
        const created = this.deps.rigRepo.createRig(rigSpec.name, opts?.installRoot);
        // OF-32: recorded in the creating transaction, so a rig never exists without the source it was made from.
        if (opts?.specSourcePath) this.deps.rigRepo.setRigSpecSource(created.id, opts.specSourcePath);
        return created;
      });
      const rig = create();
      rigId = rig.id;
      createdRigId = rig.id;
      const nonInterruptive = opts?.nonInterruptive ?? rigSpec.nonInterruptive;
      if (nonInterruptive !== undefined) this.deps.rigRepo.setRigNonInterruptive(rigId, nonInterruptive);
      if (rigSpec.questionPolicy?.autoAnswerAfter !== undefined) this.deps.rigRepo.setRigQuestionAutoAnswerMinutes(rigId, rigSpec.questionPolicy.autoAnswerAfter);
      // PL-007: persist typed workspace block (when declared) on the rig
      // record. Whoami / node-inventory read it via getRigWorkspace().
      if (rigSpec.workspace) {
        this.deps.rigRepo.setRigWorkspace(rigId, rigSpec.workspace);
      }
      // #25: the second rig-persist site (see materializeValidatedSpec).
      if (rigSpec.managedBlocks?.["claude-code"]) {
        this.deps.rigRepo.setRigClaudeManagedBlockFile(rigId, rigSpec.managedBlocks["claude-code"]);
      }
      // OPR.0.4.8.3 Seam B: the SECOND rig-persist site (bootstrap instantiate path) —
      // both sites must write or the rig ref silently drops on one instantiate path.
      // Guard-F1: resolved rig attachment persists here too (declaringDir = rigRoot).
      if (rigSpec.permissionPolicy) {
        this.deps.rigRepo.setRigPermissionPolicy(rigId, rigSpec.permissionPolicy);
        const rigAttachment = resolvePermissionPolicyAttachment(rigSpec.permissionPolicy, rigRoot, {
          readFile: (p) => this.deps.fsOps.readFile(p),
        });
        this.deps.rigRepo.setRigPolicyProvenance(rigId, {
          origin: rigAttachment.origin,
          resolvedTarget: rigAttachment.resolvedTarget ?? null,
          declaringDir: rigAttachment.origin === "custom" ? rigRoot : null,
          launchPosture: rigAttachment.launchPosture,
        });
      }
    } catch (err) {
      if (err instanceof GenerationChanged) return { ok: false, code: "generation_unconfirmed", message: err.message };
      // #141: a replacement that failed to finish creating must not leave the prior generation hidden.
      const restoreNote = createdRigId && archivedGenerations.length > 0 ? (this.deps.rigRepo.deleteRig(createdRigId), restoreArchived()) : "";
      return { ok: false, code: "instantiate_error", message: `${(err as Error).message}${restoreNote}` };
    }

    // 5. Create pods + nodes + edges, then launch in topological order
    const nodeResults: { logicalId: LogicalId; status: "launched" | "failed" | "attention_required"; error?: string; evidence?: string; sessionName?: SessionName; paneTail?: string }[] = [];
    const nodeIdMap: Record<string, NodeId> = {}; // "pod.member" -> node DB id
    const launchedSessionNames: string[] = []; // Track for orphan cleanup on total failure
    const podInstantiateWarnings = preflight.warnings;
    for (const id of archivedGenerations) {
      podInstantiateWarnings.push(`Archived the stopped earlier "${rigSpec.name}" rig ${id}; its records are kept. Restore it with ${setOff(`rig unarchive ${shellWord(id)}`)}.`);
    }

    // OPR.0.5.3.6 (r2-B1) — instantiate() is the REAL rig-up door (/api/up →
    // bootstrap → here), and like the rig-persist sites above, BOTH
    // instantiation paths must install or defaults silently drop on one of
    // them (materializeValidatedSpec carries the same guarded block). Runs
    // BEFORE node launch so seats can read their defaults from first boot.
    // Best-effort, doubly guarded: the installer itself never throws, and this
    // wrapper makes even a broken injected fsOps a named warning, never a
    // failed rig.
    if (this.deps.topologyRootResolver) {
      try {
        const defaults = installTopologyDefaults({
          specDir: rigRoot,
          rigName: rigSpec.name,
          podIds: rigSpec.pods.map((pod) => pod.id),
          topologyRoot: this.deps.topologyRootResolver(),
        });
        for (const f of defaults.failed) {
          podInstantiateWarnings.push(`topology-defaults: could not install ${f.path}: ${f.error}`);
        }
      } catch (err) {
        podInstantiateWarnings.push(`topology-defaults: installer failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Store per-member context for deferred launch
    const memberContext = new Map<string, { pod: typeof rigSpec.pods[0]; member: typeof rigSpec.pods[0]["members"][0]; podId: string; nodeId: NodeId; resolveResult: any; configResult: any }>();

    // Phase 1: Create all pods and collect member entries
    const podIdMap: Record<string, string> = {}; // pod.id -> DB pod id
    const memberEntries: Array<{ pod: typeof rigSpec.pods[0]; member: typeof rigSpec.pods[0]["members"][0]; podId: string; qualifiedId: LogicalId }> = [];

    for (const pod of rigSpec.pods) {
      let podId: string;
      try {
        const podRecord = this.deps.podRepo.createPod(rigId, pod.id, pod.label, {
          summary: pod.summary,
          continuityPolicyJson: pod.continuityPolicy ? JSON.stringify(pod.continuityPolicy) : undefined,
        });
        podId = podRecord.id;
        podIdMap[pod.id] = podId;
      } catch (err) {
        nodeResults.push(...pod.members.map((m) => ({ logicalId: qualifyLogicalId(pod.id, m.id), status: "failed" as const, error: `Pod creation failed: ${(err as Error).message}` })));
        continue;
      }
      for (const member of pod.members) {
        memberEntries.push({ pod, member, podId, qualifiedId: qualifyLogicalId(pod.id, member.id) });
      }
    }

    // Sort members by topological launch order
    const orderMap = new Map(launchOrder.map((id, i) => [id, i]));
    memberEntries.sort((a, b) => (orderMap.get(a.qualifiedId) ?? 999) - (orderMap.get(b.qualifiedId) ?? 999));

    // Prelaunch hook: service gate runs after topology setup, before any node launch.
    //
    // OPR.0.3.2.22 Bug 2: if the hook fails, roll back the rig record so
    // the spec name is left free for a clean retry. Pods rely on rigs
    // via ON DELETE CASCADE so deleting the rig is sufficient.
    let rollbackServices: (() => Promise<void>) | undefined;
    if (opts?.prelaunchHook) {
      const hookResult = await opts.prelaunchHook(rigId, archivedGenerations);
      if (!hookResult.ok) {
        let restoreNote = "";
        if (!hookResult.retainRig) {
          this.deps.rigRepo.deleteRig(rigId);
          restoreNote = restoreArchived();
        }
        return { ok: false, code: hookResult.code === "compose_project_conflict" ? "compose_project_conflict" : "service_boot_failed", message: `${hookResult.message}${restoreNote}` };
      }
      rollbackServices = hookResult.rollback;
    }

    // Phase 2: Process members in launch order
    for (const { pod, member, podId, qualifiedId } of memberEntries) {

        // Terminal fast-path: skip agent resolution and profile resolution
        if (member.agentRef === "builtin:terminal") {
          const termResult = await this.processTerminalMember(
            rigId, rigSpec, rigRoot, pod, member, podId, qualifiedId, nodeIdMap, launchedSessionNames, podInstantiateWarnings, opts?.cwdOverride,
          );
          nodeResults.push(termResult);
          continue;
        }

        // Resolve agent ref
        const resolveResult = resolveAgentRef(member.agentRef, rigRoot, this.deps.fsOps);
        if (!resolveResult.ok) {
          nodeResults.push({ logicalId: qualifiedId, status: "failed", error: agentRefFailureMessage(resolveResult) });
          continue;
        }

        // Resolve node config (profile + precedence)
        const configResult = this.resolveMemberConfig({ resolveResult, rigSpec, rigRoot, pod, member, cwdOverride: opts?.cwdOverride });
        if (!configResult.ok) {
          nodeResults.push({ logicalId: qualifiedId, status: "failed", error: configResult.errors.join("; ") });
          continue;
        }

        // The seat's own Claude config home, in its one canonical spelling (claude-config-dir.ts).
        const claudeHome = memberClaudeConfigDir(member.claudeConfigDir, this.deps.host.environment());
        if (!claudeHome.ok) {
          nodeResults.push({ logicalId: qualifiedId, status: "failed", error: `${qualifiedId}: claude_config_dir ${claudeHome.reason}` });
          continue;
        }

        // Create node
        const createUnit = this.db.transaction(() => {
          // pda: the up-front check (step 1c) ran before awaits (preflight, stop confirmation, the prelaunch hook, other
          // members' launches) during which another rig can take the agent. Re-check HERE, in the same synchronous
          // step as the insert, and fail this member into the existing per-member failure path.
          const pdaConflict = this.pdaBindingConflict(member.pda);
          if (pdaConflict) throw new Error(pdaConflict);
          const node = this.deps.rigRepo.addNode(rigId, qualifiedId, {
            // OPR.0.4.6.FAC1 (VM-caught): the pod-aware bootstrap
            // instantiate-from-YAML path (`rig up <spec>`) creates agent
            // nodes via this INLINE addNode, NOT createMemberNode — so
            // it needs its own role wire or every up'd rig persists
            // role=NULL and role→seat resolution can never match. This
            // is the FOURTH node-creation site (materialize/expand/
            // add_member share createMemberNode; this one does not); the
            // C1 sibling-layer sweep missed it because its tests
            // exercised the createMemberNode paths, not bootstrap.
            role: member.role,
            runtime: member.runtime,
            model: member.model ?? configResult.config.model,
            effort: member.effort ?? configResult.config.effort,
            remoteControl: member.remoteControl,
            askInModal: member.askInModal,
            codeMode: member.codeMode,
            ...(claudeHome.value ? { claudeConfigDir: claudeHome.value } : {}),
            pda: member.pda,
            envPassthrough: member.envPassthrough,
            modelOverrides: member.modelOverrides,
            piLinkOperatorModels: member.piLinkOperatorModels,
            codexConfigProfile: member.codexConfigProfile,
            // OPR.0.4.8.3 Seam B: bootstrap inline addNode is the FOURTH node-creation
            // site (see the role wire note above) — same member-ref persistence as
            // createMemberNode or `rig up <spec>` seats lose their policy ref.
            permissionPolicy: member.permissionPolicy,
            sessionSource: member.sessionSource,
            cwd: configResult.config.cwd,
            restorePolicy: configResult.config.restorePolicy,
            podId,
            agentRef: member.agentRef,
            profile: member.profile,
            label: member.label,
            resolvedSpecName: configResult.config.resolvedSpecName,
            resolvedSpecVersion: configResult.config.resolvedSpecVersion,
            resolvedSpecHash: configResult.config.resolvedSpecHash,
          });
          // Guard multi-seat correction (16e853a7): node creation + required provenance
          // are ONE ATOMIC UNIT (SQLite savepoint). A setter fault rolls the INSERT back
          // too — under partial-success semantics the sibling may proceed, but a failed
          // member can never survive as a half-created node whose restore posture would
          // widen to the rig attachment. (Previously the row survived with provenance
          // null, and resolveRestorePosture fell through to rig full_bypass.)
          const bootstrapAttachment = this.resolveMemberPolicyAttachment(member.permissionPolicy, rigSpec.permissionPolicy, rigRoot);
          if (bootstrapAttachment) this.persistNodePolicyProvenanceStrict(node.id, bootstrapAttachment);
          return node.id;
        });
        let nodeId: NodeId;
        try {
          nodeId = createUnit();
          // nodeIdMap only AFTER the atomic unit succeeds (Guard contract item 2).
          nodeIdMap[qualifiedId] = nodeId;
        } catch (err) {
          nodeResults.push({ logicalId: qualifiedId, status: "failed", error: (err as Error).message });
          continue;
        }

        const launched = await this.launchExistingAgentMember({
          rigId,
          rigSpec,
          rigRoot,
          cwdOverride: opts?.cwdOverride,
          force: opts?.force,
          pod,
          member,
          qualifiedId,
          nodeId,
          resolveResult,
          configResult,
        });
        if (launched.sessionName) {
          launchedSessionNames.push(launched.sessionName);
        }
        if (launched.warnings?.length) {
          podInstantiateWarnings.push(...launched.warnings);
        }
        nodeResults.push({
          logicalId: qualifiedId,
          status: launched.status,
          error: launched.error,
          evidence: launched.evidence,
          sessionName: launched.sessionName,
          // workspaces-o9o.3: transient, beside the error; responses only.
          ...(launched.paneTail ? { paneTail: launched.paneTail } : {}),
        });
      }

    // Create pod-local edges (after all members created)
    for (const pod of rigSpec.pods) {
      for (const edge of pod.edges) {
        const fromId = nodeIdMap[qualifyLogicalId(pod.id, edge.from)];
        const toId = nodeIdMap[qualifyLogicalId(pod.id, edge.to)];
        if (fromId && toId) {
          try {
            this.deps.rigRepo.addEdge(rigId, fromId, toId, edge.kind);
          } catch { /* best-effort */ }
        }
      }
    }

    // Create cross-pod edges
    for (const edge of rigSpec.edges) {
      const fromId = nodeIdMap[edge.from];
      const toId = nodeIdMap[edge.to];
      if (fromId && toId) {
        try {
          this.deps.rigRepo.addEdge(rigId, fromId, toId, edge.kind);
        } catch { /* best-effort */ }
      }
    }

    // OPR.0.3.2.CT (conveyor-trust-minimal-fix):
    // Distinguish recoverable attention_required (e.g., workspace trust
    // gate) from terminal failure. ANY attention_required node means
    // the rig is operator-recoverable — do NOT tear down. Only when
    // every node is TERMINALLY failed (status === "failed") does the
    // tear-down run, preserving the existing failure-cleanup behavior.
    //
    // For all-attention_required (no successful launch, no terminal
    // failure), surface an attention_required outcome that carries
    // the actionable per-node detail. The route returns a 3-part
    // error pointing the operator at the approve→resume path. Sessions
    // remain in startup_status='attention_required' so `rig ps` lists
    // them and tmux panes are NOT killed.
    const hasAttention = nodeResults.some((n) => n.status === "attention_required");
    const hasLaunched = nodeResults.some((n) => n.status === "launched");
    const allTerminal = nodeResults.length > 0 && nodeResults.every((n) => n.status === "failed");

    if (allTerminal) {
      let serviceCleanupError: string | undefined;
      let restoreNote = "";
      const cleanup = async () => {
        if (this.deps.tmuxAdapter) {
          for (const sessionName of launchedSessionNames) {
            if (this.deps.tmuxAdapter.probeSession) {
              let probe;
              try {
                probe = await this.deps.tmuxAdapter.probeSession(sessionName);
              } catch {
                return; // Unknown state: retain the rig for recovery.
              }
              if (probe.state === "absent") continue;
              if (probe.state !== "present") return;
            }
            const stopped = await this.deps.tmuxAdapter.killSession(sessionName);
            if (!stopped.ok && (stopped.code !== "session_not_found" || /no server running/i.test(stopped.message ?? ""))) return;
          }
        }
        try {
          await rollbackServices?.();
        } catch (error) {
          serviceCleanupError = `Service cleanup failed; rig ${rigId} retained for recovery: ${String(error)}`;
          return;
        }
        this.deps.rigRepo.deleteRig(rigId);
        restoreNote = restoreArchived();
      };
      const guard = this.deps.tmuxAdapter?.deliveryGuard;
      if (guard) await guard.lifecycle(Object.values(nodeIdMap), cleanup);
      else await cleanup();
      const details = nodeResults.map((n) => `${n.logicalId}: ${n.error ?? "unknown"}`).join("; ");
      // workspaces-o9o.3: bootstrap persists `message` (bootstrap.failed), so the failed seats' pane tails ride beside it.
      const paneTails = nodeResults.flatMap((n) => n.paneTail ? [{ logicalId: n.logicalId, paneTail: n.paneTail }] : []);
      return { ok: false, code: "instantiate_error", message: `all node launches/startups failed — ${details}${serviceCleanupError ? `; ${serviceCleanupError}` : ""}${restoreNote}`,
        ...(paneTails.length > 0 ? { paneTails } : {}) };
    }

    // OF-107: the rig now records a spec source that a later fresh launch will refuse. Said here, while the operator is
    // looking at the launch, not first when a restore or `rig seat launch --fresh` is refused.
    if (opts?.specSourcePath) {
      const untrusted = this.untrustedSpecSourceWarning(rigId, opts.specSourcePath);
      if (untrusted) podInstantiateWarnings.push(untrusted);
    }

    if (hasAttention && !hasLaunched) {
      // All-attention_required path — rig + sessions PRESERVED; no
      // tear-down. Inspect the session and reason to distinguish native
      // decisions from failed/exited runtimes before choosing recovery.
      const attentionNodes = nodeResults
        .filter((n) => n.status === "attention_required")
        .map((n) => ({
          logicalId: n.logicalId,
          sessionName: n.sessionName ?? "",
          evidence: n.evidence,
          reason: n.error ?? "node awaiting attention",
        }));
      // workspaces-o9o.89: every seat's tail, a failed one's beside the waiting ones' (as instantiate_error carries them).
      const attentionPaneTails = nodeResults.flatMap((n) => n.paneTail ? [{ logicalId: n.logicalId, paneTail: n.paneTail }] : []);
      // Emit rig.imported so callers see the rig exists; nodes are
      // attention_required, not "launched", so `rig ps` shows the
      // correct lifecycle state.
      try {
        this.deps.eventBus.emit({
          type: "topology.roster_recorded",
          rigId,
          intendedNodeIds: Object.values(nodeIdMap),
          source: "materialized_topology",
        });
        this.deps.eventBus.emit({ type: "rig.imported", rigId, specName: rigSpec.name, specVersion: rigSpec.version });
      } catch { /* best-effort */ }
      return {
        ok: false,
        code: "attention_required",
        message: `${attentionNodes.length} node${attentionNodes.length === 1 ? " requires" : "s require"} attention before becoming interactive. Inspect the affected sessions and reasons before choosing recovery.`,
        rigId,
        attentionNodes,
        // #141: the replacement is kept on this path, so its archive notice must reach the user too.
        ...(archivedGenerations.length > 0 ? { warnings: podInstantiateWarnings } : {}),
        // workspaces-o9o.89: the seats' pane tails beside the attention nodes, as instantiate_error carries them (o9o.3).
        ...(attentionPaneTails.length > 0 ? { paneTails: attentionPaneTails } : {}),
      };
    }

    // Emit rig.imported
    try {
      this.deps.eventBus.emit({
        type: "topology.roster_recorded",
        rigId,
        intendedNodeIds: Object.values(nodeIdMap),
        source: "materialized_topology",
      });
      this.deps.eventBus.emit({ type: "rig.imported", rigId, specName: rigSpec.name, specVersion: rigSpec.version });
    } catch { /* best-effort */ }

    // Carry sessionName + evidence through to InstantiateResult.nodes
    // so BootstrapOrchestrator can build AttentionNode[] in the mixed
    // launched+attention_required path (guard verdict
    // qitem-20260518082933 BLOCKER 1).
    const resultNodes = nodeResults.map((n) => ({
      logicalId: n.logicalId,
      status: n.status,
      error: n.error,
      sessionName: n.sessionName,
      evidence: n.evidence,
      ...(n.paneTail ? { paneTail: n.paneTail } : {}),
    }));

    return {
      ok: true,
      result: { rigId, specName: rigSpec.name, specVersion: rigSpec.version, nodes: resultNodes, warnings: podInstantiateWarnings.length > 0 ? podInstantiateWarnings : undefined },
    };
  }

  private computePodLaunchOrder(rigSpec: PodRigSpec): LogicalId[] {
    const LAUNCH_DEP_KINDS = new Set(["delegates_to", "spawned_by"]);
    const allIds: string[] = [];
    const inDegree: Record<string, number> = {};
    const adjacency: Record<string, string[]> = {};

    // Collect all qualified member ids
    for (const pod of rigSpec.pods) {
      for (const member of pod.members) {
        const qid = qualifyLogicalId(pod.id, member.id);
        allIds.push(qid);
        inDegree[qid] = 0;
        adjacency[qid] = [];
      }
    }

    // Build adjacency from pod-local edges (qualify them) and cross-pod edges (already qualified)
    for (const pod of rigSpec.pods) {
      for (const edge of pod.edges) {
        if (!LAUNCH_DEP_KINDS.has(edge.kind)) continue;
        const from = `${pod.id}.${edge.kind === "delegates_to" ? edge.from : edge.to}`;
        const to = `${pod.id}.${edge.kind === "delegates_to" ? edge.to : edge.from}`;
        if (adjacency[from]) { adjacency[from]!.push(to); inDegree[to] = (inDegree[to] ?? 0) + 1; }
      }
    }
    for (const edge of rigSpec.edges) {
      if (!LAUNCH_DEP_KINDS.has(edge.kind)) continue;
      const from = edge.kind === "delegates_to" ? edge.from : edge.to;
      const to = edge.kind === "delegates_to" ? edge.to : edge.from;
      if (adjacency[from] && adjacency[to]) {
        adjacency[from]!.push(to);
        inDegree[to] = (inDegree[to] ?? 0) + 1;
      }
    }

    // Topological sort with alphabetical tiebreaker
    const queue = allIds.filter((id) => inDegree[id] === 0).sort();
    const order: string[] = [];
    while (queue.length > 0) {
      const current = queue.shift()!;
      order.push(current);
      for (const neighbor of (adjacency[current] ?? []).sort()) {
        inDegree[neighbor]! -= 1;
        if (inDegree[neighbor] === 0) {
          let inserted = false;
          for (let i = 0; i < queue.length; i++) {
            if (queue[i]!.localeCompare(neighbor) > 0) { queue.splice(i, 0, neighbor); inserted = true; break; }
          }
          if (!inserted) queue.push(neighbor);
        }
      }
    }

    // Cycle detection: if any nodes remain unvisited, the graph has a cycle
    if (order.length < allIds.length) {
      const cycled = allIds.filter((id) => !order.includes(id));
      throw new Error(`Dependency cycle detected among nodes: ${cycled.join(", ")}`);
    }

    return order.map((id) => mintLogicalId(id));
  }

  private async processTerminalMember(
    rigId: RigId,
    rigSpec: PodRigSpec,
    rigRoot: string,
    pod: PodRigSpec["pods"][0],
    member: RigSpecPodMember,
    podId: string,
    qualifiedId: LogicalId,
    nodeIdMap: Record<string, string>,
    launchedSessionNames: string[],
    warnings: string[],
    cwdOverride?: string,
  ): Promise<{ logicalId: LogicalId; status: "launched" | "failed"; error?: string }> {
    const effectiveCwd = resolveLaunchCwd(member.cwd, rigRoot, this.deps.host, cwdOverride);
    // Create node with sentinel values
    let nodeId: NodeId;
    try {
      const node = this.deps.rigRepo.addNode(rigId, qualifiedId, {
        runtime: member.runtime,
        model: member.model,
        effort: member.effort,
        cwd: effectiveCwd,
        restorePolicy: "checkpoint_only",
        podId,
        agentRef: member.agentRef,
        profile: member.profile,
        label: member.label,
      });
      nodeId = node.id;
      nodeIdMap[qualifiedId] = nodeId;
    } catch (err) {
      return { logicalId: qualifiedId, status: "failed", error: (err as Error).message };
    }

    const launched = await this.launchExistingTerminalMember({
      rigId,
      rigSpec,
      rigRoot,
      cwdOverride,
      pod,
      member,
      qualifiedId,
      nodeId,
    });
    if (launched.sessionName) {
      launchedSessionNames.push(launched.sessionName);
    }
    if (launched.warnings?.length) {
      warnings.push(...launched.warnings);
    }
    return {
      logicalId: qualifiedId,
      status: launched.status,
      error: launched.error,
    };
  }

  private findMemberContext(
    rigSpec: PodRigSpec,
    qualifiedId: LogicalId,
  ): { pod: RigSpecPod; member: RigSpecPodMember } | null {
    const [podId, memberId] = qualifiedId.split(".", 2);
    if (!podId || !memberId) return null;
    const pod = rigSpec.pods.find((entry) => entry.id === podId);
    const member = pod?.members.find((entry) => entry.id === memberId);
    return pod && member ? { pod, member } : null;
  }

  /**
   * create-node primitive (OPR.0.3.3.24): mint a fresh node row for one member
   * (fresh stable id + fresh qualified logical id, `pod_id` = the given pod) plus
   * the matching `node.added` event. Extracted from materialize's loop so the
   * `add_member` converge op and a de-YAML'd `expand` create a member node
   * WITHOUT fabricating a synthetic rig spec. Identity-migration-FREE: addNode
   * mints a brand-new identity; nothing existing re-keys. The caller pushes the
   * returned `event` into its transaction's persisted-events list.
   */
  createMemberNode(input: {
    rigId: RigId;
    qualifiedId: LogicalId;
    member: RigSpecPodMember;
    podId: string;
    rigRoot: string;
    cwdOverride?: string;
    /** workspaces-gy8r: the task the add_member gate admitted this seat for. */
    taskRef?: TaskRef;
  }) {
    const effectiveCwd = resolveLaunchCwd(input.member.cwd, input.rigRoot, this.deps.host, input.cwdOverride);
    // pda: the daemon-wide uniqueness check, here because every materialize/expand/add_member seat passes through this
    // one door, and a seat created earlier in the same transaction is already visible to the next member's check.
    const pdaConflict = this.pdaBindingConflict(input.member.pda);
    if (pdaConflict) throw { code: "materialize_conflict", message: `${input.qualifiedId}: ${pdaConflict}` };
    const claudeHome = memberClaudeConfigDir(input.member.claudeConfigDir, this.deps.host.environment());
    if (!claudeHome.ok) throw { code: "materialize_conflict", message: `${input.qualifiedId}: claude_config_dir ${claudeHome.reason}` };
    const node = this.deps.rigRepo.addNode(input.rigId, input.qualifiedId, {
      role: input.member.role,
      runtime: input.member.runtime,
      model: input.member.model,
      effort: input.member.effort,
      remoteControl: input.member.remoteControl,
      askInModal: input.member.askInModal,
      codeMode: input.member.codeMode,
      ...(input.taskRef !== undefined ? { taskRef: input.taskRef } : {}),
      ...(claudeHome.value ? { claudeConfigDir: claudeHome.value } : {}),
      pda: input.member.pda,
      envPassthrough: input.member.envPassthrough,
      modelOverrides: input.member.modelOverrides,
      piLinkOperatorModels: input.member.piLinkOperatorModels,
      codexConfigProfile: input.member.codexConfigProfile,
      // OPR.0.4.8.3 Seam B: the member's OWN raw ref persists on the node (like role);
      // rig-level lives on the rig row; precedence applies at RESOLUTION, not storage.
      permissionPolicy: input.member.permissionPolicy,
      sessionSource: input.member.sessionSource,
      cwd: effectiveCwd,
      restorePolicy: input.member.restorePolicy,
      podId: input.podId,
      agentRef: input.member.agentRef,
      profile: input.member.profile,
      label: input.member.label,
    });
    const event = this.deps.eventBus.persistWithinTransaction({
      type: "node.added",
      rigId: input.rigId,
      nodeId: node.id,
      logicalId: input.qualifiedId,
    });
    return { node, event };
  }

  /**
   * launch-binding primitive (OPR.0.3.3.24): given an already-created node and
   * its member context, bring it fully live — harness launch + startup
   * projection + delivery + readiness + `@rigged_*` metadata. Dispatches the
   * terminal vs agent launch path. Extracted as an independently-callable
   * primitive so launchMaterialized's loop, `expand`, and the `add_member`
   * converge op all launch a node WITHOUT fabricating a synthetic rig spec.
   * Behaviour is identical to the prior inline dispatch.
   */
  async launchBinding(input: {
    rigId: RigId;
    rigSpec: PodRigSpec;
    rigRoot: string;
    pod: RigSpecPod;
    member: RigSpecPodMember;
    qualifiedId: LogicalId;
    nodeId: NodeId;
    cwdOverride?: string;
  }): Promise<{ status: "launched" | "failed" | "attention_required"; error?: string; evidence?: string; sessionName?: SessionName; warnings?: string[]; paneTail?: string }> {
    return input.member.agentRef === "builtin:terminal"
      ? this.launchExistingTerminalMember(input)
      : this.launchExistingAgentMember(input);
  }

  /**
   * OPR.0.4.8.3 Seam B — the ONE precedence + resolution point for a seat's permission
   * policy at launch: member ref > rig ref > absent (undefined = the env-driven floor).
   * Custom refs resolve relative to the rig root (the declaring RigSpec's directory in a
   * materialized rig). Returns undefined when no ref is attached at either level.
   */
  private resolveMemberPolicyAttachment(
    memberRef: string | undefined,
    rigRef: string | undefined | null,
    rigRoot: string,
  ): ResolvedPolicyAttachment | undefined {
    const ref = resolvePermissionPolicyRefValue(memberRef, rigRef);
    if (!ref) return undefined;
    return resolvePermissionPolicyAttachment(ref, rigRoot, {
      readFile: (p) => this.deps.fsOps.readFile(p),
    });
  }

  /** Seam B Guard-F2: the STRICT materialize/add-member persist — provenance here is
   *  LOAD-BEARING restart state; a real write failure must fail the surrounding
   *  transaction, never commit a node without it. (The repository setter itself still
   *  no-ops on pre-057 legacy fixture DBs — that narrow compatibility is preserved.) */
  private persistNodePolicyProvenanceStrict(nodeId: NodeId, attachment: ResolvedPolicyAttachment): void {
    this.deps.rigRepo.setNodePolicyProvenance(nodeId, {
      origin: attachment.origin,
      resolvedTarget: attachment.resolvedTarget ?? null,
      declaringDir: attachment.declaringDir ?? null,
      launchPosture: attachment.launchPosture,
    });
  }

  /** Seam B: the LAUNCH-time refresh stays best-effort (idempotent re-write on an already-
   *  materialized node; a transient failure must not block a launch). */
  private persistNodePolicyProvenance(nodeId: NodeId, attachment: ResolvedPolicyAttachment): void {
    try {
      this.persistNodePolicyProvenanceStrict(nodeId, attachment);
    } catch { /* best-effort on launch refresh only */ }
  }

  /** The S04 skill loadout a seat's launch reconciles, or null when there is nothing to reconcile (no loadout, no
   *  reconciler wired, or a runtime the managed catalog does not project for). The topology owner is the seat's
   *  canonical session name: the same owner at first launch and at every re-read. */
  private seatSkillProjection(
    config: { skillLoadout?: SkillLoadout; runtime: string; cwd: string },
    canonicalSessionName: SessionName,
  ): SeatSkillProjection | null {
    if (!config.skillLoadout || !this.deps.skillReconciler) return null;
    if (config.runtime !== "claude-code" && config.runtime !== "codex") return null;
    return { loadout: config.skillLoadout, runtime: config.runtime, cwd: config.cwd, topologyOwner: canonicalSessionName };
  }

  /**
   * One seat's S04 skill reconcile, shared by first launch and the OF-32 re-read. `apply: false` checks and writes
   * nothing. Plugin skills never stop a seat that launched before them: if they cannot be projected, the seat starts
   * with the rest of its loadout and says why.
   */
  private reconcileSeatSkills(skills: SeatSkillProjection, apply: boolean): SeatSkillProjectionResult {
    const reconciler = this.deps.skillReconciler;
    if (!reconciler) return { ok: true, warnings: [] };
    const warnings: string[] = [];
    const reconcile = (selected: SkillLoadout) => reconciler({
      loadout: selected, runtime: skills.runtime, cwd: skills.cwd, apply, topologyOwner: skills.topologyOwner,
    });
    const loadout = skills.loadout;
    let projection = reconcile(loadout);
    if (!projection.ok && loadout.entries.some((entry) => entry.pluginId)) {
      const withoutPlugins = reconcile({ ...loadout, entries: loadout.entries.filter((entry) => !entry.pluginId) });
      if (withoutPlugins.ok) {
        warnings.push(`plugin_skills_not_projected: ${projection.errors.map((error) => `${error.code}: ${error.message}`).join("; ")}`);
        projection = withoutPlugins;
      }
    }
    if (!projection.ok) {
      return { ok: false, error: projection.errors.map((error) => `${error.code}: ${error.message}`).join("; ") };
    }
    for (const receipt of projection.receipts.filter(isKeptPluginSkill)) {
      warnings.push(`plugin_skill_kept: ${receipt.id}: ${receipt.detail.slice("kept: ".length)} (${receipt.target})`);
    }
    return { ok: true, warnings, ...(projection.topologySelection ? { topologySelection: projection.topologySelection } : {}) };
  }

  /** OF-32 N6: apply the skill loadout a re-read checked, once the caller has cleared the way to launch. */
  projectSeatSkills(skills: SeatSkillProjection): SeatSkillProjectionResult {
    return this.reconcileSeatSkills(skills, true);
  }

  private async launchExistingAgentMember(input: {
    rigId: RigId;
    rigSpec: PodRigSpec;
    rigRoot: string;
    pod: RigSpecPod;
    member: RigSpecPodMember;
    qualifiedId: LogicalId;
    nodeId: NodeId;
    cwdOverride?: string;
    /** P20 atom-4 — operator override: overwrite operator-edited (operator_conflict)
     *  projection targets instead of protecting them. Absent = protect (safe default). */
    force?: boolean;
    resolveResult?: ReturnType<typeof resolveAgentRef> extends infer T ? T : never;
    configResult?: ReturnType<typeof resolveNodeConfig> extends infer T ? T : never;
  }): Promise<{ status: "launched" | "failed" | "attention_required"; error?: string; evidence?: string; sessionName?: SessionName; warnings?: string[]; paneTail?: string }> {
    const guard = this.deps.tmuxAdapter?.deliveryGuard;
    if (guard && !guard.ownsLifecycle(input.nodeId)) {
      return guard.lifecycle([input.nodeId], () => this.launchExistingAgentMember(input));
    }
    const resolveResult = input.resolveResult ?? resolveAgentRef(input.member.agentRef, input.rigRoot, this.deps.fsOps);
    if (!resolveResult.ok) {
      return { status: "failed", error: agentRefFailureMessage(resolveResult) };
    }

    const configResult = input.configResult ?? this.resolveMemberConfig({
      resolveResult,
      rigSpec: input.rigSpec,
      rigRoot: input.rigRoot,
      pod: input.pod,
      member: input.member,
      cwdOverride: input.cwdOverride,
    });
    if (!configResult.ok) {
      return { status: "failed", error: configResult.errors.join("; ") };
    }

    this.updateNodeResolvedConfig(input.nodeId, configResult.config);
    // Persist the member's current remote_control declaration (set or withdrawn) so restore, which reads
    // the node, launches with exactly what the spec says. Outside the best-effort block above: a seat
    // that silently lost its remote declaration would restore without it.
    this.deps.rigRepo.setNodeRemoteControl(input.nodeId, input.member.remoteControl === true);
    // The same for ask_in_modal: restore and handover read the node, so it must hold the spec's current declaration.
    this.deps.rigRepo.setNodeAskInModal(input.nodeId, input.member.askInModal === true);
    // And code_mode (workspaces-o9o.123): restore, handover and the resume probe read the node.
    this.deps.rigRepo.setNodeCodeMode(input.nodeId, input.member.codeMode === true);

    // OPR.0.4.8.3 Seam B: resolve the seat's permission-policy attachment once for this
    // launch (member > rig precedence; declaring dir = the rig root, where the declaring
    // RigSpec + its relative policy files live). Also persists restart-stable provenance.
    // R2 HIGH-1: the LIVE binding must AGREE with persisted provenance — structured
    // add-member/expansion launch with a SYNTHETIC minimal spec (no rig-level ref), so
    // when the in-memory spec resolves nothing, the PERSISTED node provenance (written in
    // the creation tx) and then the PERSISTED rig attachment are the binding's truth.
    const policyAttachment = this.resolveMemberPolicyAttachment(input.member.permissionPolicy, input.rigSpec.permissionPolicy, input.rigRoot);
    if (policyAttachment) this.persistNodePolicyProvenance(input.nodeId, policyAttachment);
    // R2 terminal (954d97a0): TRUE ABSENCE binds the locked MINIMUM FLOOR explicitly
    // (README v4 "DEFAULT IF NONE ATTACHED = the minimum floor"; FINAL2) — ambient
    // OPENRIG_YOLO must never widen a seat with no attachment. Absence stays honest
    // (no fabricated attachment/provenance); only the lifecycle BINDING is explicit.
    const launchPosture = policyAttachment?.launchPosture
      ?? this.deps.rigRepo.getNodePolicyProvenance(input.nodeId)?.launchPosture
      ?? this.deps.rigRepo.getRigPolicyProvenance(input.rigId)?.launchPosture
      ?? "floor";

    const sessionNameErrors = validateSessionComponents(input.pod.id, input.member.id, input.rigSpec.name);
    if (sessionNameErrors.length > 0) {
      return { status: "failed", error: sessionNameErrors.join("; ") };
    }

    const canonicalSessionName = deriveCanonicalSessionName(input.pod.id, input.member.id, input.rigSpec.name);
    const keptSkillWarnings: string[] = [];
    const skills = this.seatSkillProjection(configResult.config, canonicalSessionName);
    if (skills) {
      const projected = this.reconcileSeatSkills(skills, true);
      if (!projected.ok) return { status: "failed", error: projected.error, sessionName: canonicalSessionName };
      keptSkillWarnings.push(...projected.warnings);
    }
    // Forward per-seat silenceWindowSeconds from the resolved profile.
    // Currently inert: the live SeatActivityService poller uses the
    // global 3s default. Retained for a future per-seat-poller decision.
    const launchResult = await this.deps.nodeLauncher.launchNode(input.rigId, input.qualifiedId, {
      sessionName: canonicalSessionName,
      silenceWindowSeconds: configResult.config.activity?.silenceWindowSeconds,
    });
    if (!launchResult.ok) {
      return { status: "failed", error: launchResult.message };
    }

    try {
      this.db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?")
        .run(configResult.config.restorePolicy, launchResult.session.id);
    } catch { /* best-effort */ }

    const adapter = this.deps.adapters[input.member.runtime];
    if (!adapter) {
      return { status: "failed", error: `No adapter for runtime "${input.member.runtime}"`, sessionName: canonicalSessionName, warnings: launchResult.warnings };
    }

    const startup = this.buildMemberStartup({
      rigId: input.rigId,
      rigSpec: input.rigSpec,
      rigRoot: input.rigRoot,
      pod: input.pod,
      member: input.member,
      resolveResult,
      config: configResult.config,
      adapter,
      tmuxSession: launchResult.binding.tmuxSession,
      sessionName: canonicalSessionName,
      force: input.force,
    });
    if (!startup.ok) {
      return { status: "failed", error: startup.errors.join("; "), sessionName: canonicalSessionName, warnings: launchResult.warnings };
    }
    // P17: a divergent target is never SILENT again — each conflict rides the
    // instantiate warnings surface with the file, reason, and consequence.
    (launchResult.warnings ??= []).push(
      ...[...(configResult.config.skillWarnings ?? []), ...keptSkillWarnings].map(warning => `${canonicalSessionName}: ${warning}`),
      ...startup.conflictWarnings,
    );
    const dedupedResolvedFiles = startup.resolvedStartupFiles;

    const binding: NodeBinding = {
      id: launchResult.binding.id,
      nodeId: input.nodeId,
      tmuxSession: launchResult.binding.tmuxSession,
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: "",
      cwd: configResult.config.cwd,
      model: configResult.config.model,
      // The seat's saved effort choice wins over the authored value just written by
      // updateNodeResolvedConfig; a seat without one launches with exactly that authored value.
      effort: (readSeatEffort(this.deps.rigRepo.db, input.nodeId) ?? { effective: configResult.config.effort ?? null }).effective ?? undefined,
      ...(input.member.remoteControl ? { remoteControl: true } : {}),
      ...(input.member.askInModal ? { askInModal: true } : {}),
      ...(input.member.codeMode ? { codeMode: true } : {}),
      ...(input.member.pda ? { pda: input.member.pda } : {}),
      codexConfigProfile: input.member.codexConfigProfile,
      // OPR.0.4.8.3 Seam B: resolved launch posture (member > rig > persisted > FLOOR)
      // binds per-seat explicitly; adapters thread it into the yolo-mode helpers.
      launchPosture,
    };

    // session_source dispatch: fork (native runtime fork) vs rebuild (artifact-
    // injected fresh launch) vs agent_image (PL-016 Item 4: dispatch through
    // fork using the image's resume token). Mutually exclusive on a member.
    let forkSourceOpt: { forkSource: { kind: "native_id" | "artifact_path" | "name" | "last"; value?: string } } | undefined;
    let rebuildArtifactsOpt: { rebuildArtifacts: import("./runtime-adapter.js").ResolvedStartupFile[] } | undefined;
    // Stash the consumed image id + library handle so the post-launch block
    // can bump fork_count only on startupResult.ok===true (lastUsedAt
    // already bumped optimistically in the dispatch branch).
    let consumedAgentImageId: string | undefined;
    let consumedAgentImageRoot: string | undefined;
    let consumedAgentImageLibrary: import("./agent-images/agent-image-library-service.js").AgentImageLibraryService | undefined;
    if (input.member.sessionSource?.mode === "fork") {
      const ref = input.member.sessionSource.ref;
      forkSourceOpt = {
        forkSource: {
          kind: ref.kind,
          ...(ref.value !== undefined ? { value: ref.value } : {}),
        },
      };
    } else if (input.member.sessionSource?.mode === "rebuild") {
      const { resolveRebuildArtifacts } = await import("./session-source-rebuild-resolver.js");
      const resolved = resolveRebuildArtifacts(input.member.sessionSource);
      if (!resolved.ok) {
        return { status: "failed", error: resolved.error, sessionName: canonicalSessionName };
      }
      rebuildArtifactsOpt = { rebuildArtifacts: resolved.files };
    } else if (input.member.sessionSource?.mode === "agent_image") {
      // PL-016 Item 4: agent_image → resolve via library + dispatch
      // through the native-fork code path so nativeResumeProbe
      // semantics are preserved
      // (docs/as-built/architecture/adapters-and-runtimes.md § Resume honesty).
      const library = this.deps.agentImageLibrary;
      if (!library) {
        return {
          status: "failed",
          error: `session_source: mode: agent_image requires the daemon AgentImageLibraryService to be wired; have the operator restart the daemon or check ~/.openrig/agent-images/ exists.`,
          sessionName: canonicalSessionName,
        };
      }
      const ref = input.member.sessionSource.ref;
      const version = ref.version ?? "1";
      // workspaces-p646: the image is read from the library roots as they are now, and an id two roots hold launches neither.
      let image: AgentImageEntry | null;
      try {
        image = library.currentImage(ref.value, version);
      } catch (err) {
        if (!(err instanceof AgentImageError)) throw err;
        return {
          status: "failed",
          error: `Agent image '${ref.value}' v${version} cannot be launched (${err.code}): ${err.message}`,
          sessionName: canonicalSessionName,
        };
      }
      if (!image) {
        return {
          status: "failed",
          error: `Agent image '${ref.value}' v${version} not found in library. Run 'rig agent-image list' to see what's installed.`,
          sessionName: canonicalSessionName,
        };
      }
      if (image.runtime !== input.member.runtime) {
        return {
          status: "failed",
          error: `Agent image '${ref.value}' v${version} runtime '${image.runtime}' does not match member '${input.member.id}' runtime '${input.member.runtime}'.`,
          sessionName: canonicalSessionName,
        };
      }
      forkSourceOpt = {
        forkSource: { kind: "native_id", value: image.sourceResumeToken },
      };
      // Pre-launch bump of lastUsedAt only — records the operator's
      // INTENT to consume the image. forkCount increments later, gated
      // on startupResult.ok===true (see post-startNode block below).
      // Best-effort: stat-write failures don't abort launch.
      try {
        library.recordConsumption(image.id, { incrementForkCount: false, root: image.libraryRoot });
      } catch (err) {
        console.warn(`[openrig] agent-image stats update failed for ${image.id}: ${(err as Error).message}`);
      }
      // Stash the consumed image for the post-launch fork-count bump.
      consumedAgentImageId = image.id;
      consumedAgentImageRoot = image.libraryRoot;
      consumedAgentImageLibrary = library;
    }

    // Agent Starter resolver dispatch (Agent Starter v1 vertical M2). When
    // `member.starterRef` is set, resolve the named registry entry into a
    // `ResolvedStartupFile[]` that prepends ahead of the member's per-agent
    // and per-pod startup files (the new STARTER layer at the front of the
    // layer chain). The resolver THROWS on a failed credential scan, missing
    // registry entry, or malformed YAML; on any throw we abort the launch
    // BEFORE `startNode` runs (no STARTER layer added; no adapter
    // `deliverStartup` called) — load-bearing credential-safety contract.
    let starterArtifacts: import("./runtime-adapter.js").ResolvedStartupFile[] | undefined;
    if (input.member.starterRef) {
      const { AgentStarterResolver } = await import("./agent-starter-resolver.js");
      const resolver = new AgentStarterResolver({ host: this.deps.host, env: this.deps.env });
      try {
        const resolved = resolver.resolveStarter(input.member.starterRef.name);
        starterArtifacts = resolved.files;
      } catch (err) {
        return {
          status: "failed",
          error: `Agent Starter resolver failed: ${(err as Error).message}`,
          sessionName: canonicalSessionName,
          warnings: launchResult.warnings,
        };
      }
    }

    // STARTER layer (artifact-seeded fresh-launch context; precedes per-agent
    // and per-pod layers). Prepended to dedupedResolvedFiles so the existing
    // `startupOrchestrator.startNode` consumes the combined chain via the
    // existing `resolvedStartupFiles` input — NO new orchestrator branch.
    const finalResolvedStartupFiles = starterArtifacts
      ? [...starterArtifacts, ...dedupedResolvedFiles]
      : dedupedResolvedFiles;

    const startupResult = await this.deps.startupOrchestrator.startNode({
      rigId: input.rigId,
      nodeId: input.nodeId,
      sessionId: launchResult.session.id,
      binding,
      adapter,
      plan: startup.plan,
      resolvedStartupFiles: finalResolvedStartupFiles,
      startupActions: startup.startupActions,
      isRestore: false,
      ...(forkSourceOpt ?? {}),
      ...(rebuildArtifactsOpt ?? {}),
    });

    // Bump fork_count only on launch success. lastUsedAt already
    // updated optimistically in the agent_image dispatch branch above.
    if (startupResult.ok && consumedAgentImageId && consumedAgentImageLibrary) {
      try {
        consumedAgentImageLibrary.recordConsumption(consumedAgentImageId, { incrementForkCount: true, root: consumedAgentImageRoot });
      } catch (err) {
        console.warn(`[openrig] agent-image fork_count bump failed for ${consumedAgentImageId}: ${(err as Error).message}`);
      }
    }

    if (startupResult.ok && this.deps.continuityPolicyMaterializer) {
      try {
        this.deps.continuityPolicyMaterializer.arm({
          compactionStrategy: configResult.config.compactionStrategy as CompactionStrategy,
          mechanic: configResult.config.mechanic,
          runtime: input.member.runtime,
          targetSession: canonicalSessionName,
          sessionId: launchResult.session.id,
        });
      } catch (err) {
        (launchResult.warnings ??= []).push(
          `continuity policy was not armed for ${canonicalSessionName}: ${(err as Error).message}`,
        );
      }
    }

    // OPR.0.3.2.CT — preserve the attention_required distinction so
    // the instantiator can leave a recoverable rig + sessions instead
    // of zero-collapsing. The session row's startup_status was already
    // persisted by startupOrchestrator.fail() (see startup-orchestrator.ts
    // lines 223-225, 241-243).
    if (startupResult.ok) {
      return {
        status: "launched",
        sessionName: canonicalSessionName,
        warnings: startupResult.warnings?.length ? [...(launchResult.warnings ?? []), ...startupResult.warnings] : launchResult.warnings,
      };
    }
    return {
      status: startupResult.startupStatus === "attention_required" ? "attention_required" : "failed",
      error: startupResult.errors.join("; "),
      evidence: startupResult.evidence,
      ...(startupResult.paneTail ? { paneTail: startupResult.paneTail } : {}),
      sessionName: canonicalSessionName,
      warnings: startupResult.warnings?.length ? [...(launchResult.warnings ?? []), ...startupResult.warnings] : launchResult.warnings,
    };
  }

  private async launchExistingTerminalMember(input: {
    rigId: RigId;
    rigSpec: PodRigSpec;
    rigRoot: string;
    pod: RigSpecPod;
    member: RigSpecPodMember;
    qualifiedId: LogicalId;
    nodeId: NodeId;
    cwdOverride?: string;
  }): Promise<{ status: "launched" | "failed"; error?: string; sessionName?: SessionName; warnings?: string[] }> {
    const guard = this.deps.tmuxAdapter?.deliveryGuard;
    if (guard && !guard.ownsLifecycle(input.nodeId)) {
      return guard.lifecycle([input.nodeId], () => this.launchExistingTerminalMember(input));
    }
    const effectiveCwd = resolveLaunchCwd(input.member.cwd, input.rigRoot, this.deps.host, input.cwdOverride);
    const terminalPolicyAttachment = this.resolveMemberPolicyAttachment(input.member.permissionPolicy, input.rigSpec.permissionPolicy, input.rigRoot);
    if (terminalPolicyAttachment) this.persistNodePolicyProvenance(input.nodeId, terminalPolicyAttachment);
    const terminalLaunchPosture = terminalPolicyAttachment?.launchPosture
      ?? this.deps.rigRepo.getNodePolicyProvenance(input.nodeId)?.launchPosture
      ?? this.deps.rigRepo.getRigPolicyProvenance(input.rigId)?.launchPosture
      ?? "floor"; // R2 terminal: absence = the locked floor, explicitly
    const sessionNameErrors = validateSessionComponents(input.pod.id, input.member.id, input.rigSpec.name);
    if (sessionNameErrors.length > 0) {
      return { status: "failed", error: sessionNameErrors.join("; ") };
    }

    const canonicalSessionName = deriveCanonicalSessionName(input.pod.id, input.member.id, input.rigSpec.name);
    const launchResult = await this.deps.nodeLauncher.launchNode(input.rigId, input.qualifiedId, { sessionName: canonicalSessionName });
    if (!launchResult.ok) {
      return { status: "failed", error: launchResult.message };
    }

    try {
      this.db.prepare("UPDATE nodes SET restore_policy = ? WHERE id = ?")
        .run("checkpoint_only", input.nodeId);
    } catch { /* best-effort */ }

    try {
      this.db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?")
        .run("checkpoint_only", launchResult.session.id);
    } catch { /* best-effort */ }

    const startup = resolveStartup({
      specStartup: { files: [], actions: [] },
      profileStartup: undefined,
      rigCultureFile: input.rigSpec.cultureFile,
      rigStartup: input.rigSpec.startup,
      podStartup: input.pod.startup,
      memberStartup: input.member.startup,
      operatorStartup: undefined,
    });
    const resolvedFiles = this.buildTerminalResolvedStartupFiles(input.rigSpec, input.rigRoot, input.pod, input.member);
    const binding: NodeBinding = {
      id: launchResult.binding.id,
      nodeId: input.nodeId,
      tmuxSession: launchResult.binding.tmuxSession,
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: "",
      cwd: effectiveCwd,
      // Seam B: a terminal seat has no harness posture flag, but the resolved/persisted
      // posture (floor when absent) still binds for provenance-consuming consumers.
      launchPosture: terminalLaunchPosture,
    };
    const adapter = this.deps.adapters["terminal"];
    if (!adapter) {
      return { status: "failed", error: 'No adapter for runtime "terminal"', sessionName: canonicalSessionName, warnings: launchResult.warnings };
    }

    const emptyPlan = {
      entries: [],
      diagnostics: [],
      conflicts: [],
      noOps: [],
      runtime: "terminal",
      cwd: effectiveCwd,
    };

    const startupResult = await this.deps.startupOrchestrator.startNode({
      rigId: input.rigId,
      nodeId: input.nodeId,
      sessionId: launchResult.session.id,
      binding,
      adapter,
      plan: emptyPlan as any,
      resolvedStartupFiles: resolvedFiles,
      startupActions: startup.actions,
      isRestore: false,
    });

    return {
      status: startupResult.ok ? "launched" : "failed",
      error: startupResult.ok ? undefined : startupResult.errors.join("; "),
      sessionName: canonicalSessionName,
      warnings: startupResult.warnings?.length ? [...(launchResult.warnings ?? []), ...startupResult.warnings] : launchResult.warnings,
    };
  }

  private updateNodeResolvedConfig(
    nodeId: NodeId,
    config: {
      restorePolicy: string;
      resolvedSpecName: string;
      resolvedSpecVersion: string;
      resolvedSpecHash: string;
      effort?: string;
    },
  ): void {
    try {
      this.db.prepare(
        `UPDATE nodes
         SET restore_policy = ?,
             resolved_spec_name = ?,
             resolved_spec_version = ?,
             resolved_spec_hash = ?
         WHERE id = ?`
      ).run(
        config.restorePolicy,
        config.resolvedSpecName,
        config.resolvedSpecVersion,
        config.resolvedSpecHash,
        nodeId,
      );
      // Always write the resolved effort — present value sets it, absent value
      // clears a previously-stored effort so spec changes take effect on next launch.
      // OPR.0.7.0.7: a seat's saved effort choice is a separate value; whether a refresh keeps
      // it is the founder's open precedence decision, asked of the one seam.
      const before = readSeatEffort(this.deps.rigRepo.db, nodeId);
      if (before?.choice && effortPrecedence.specRefreshChoice({
        choice: before.choice, authoredBefore: before.authored, authoredAfter: config.effort?.trim() || null,
      }) === "clear") {
        this.deps.rigRepo.setNodeEffortChoice(nodeId, null);
      }
      if (config.effort) {
        this.deps.rigRepo.setNodeEffort(nodeId, config.effort);
      } else {
        this.deps.rigRepo.clearNodeEffort(nodeId);
      }
    } catch {
      /* best-effort */
    }
  }

  private buildTerminalResolvedStartupFiles(
    rigSpec: PodRigSpec,
    rigRoot: string,
    pod: RigSpecPod,
    member: RigSpecPodMember,
  ): ResolvedStartupFile[] {
    const files: ResolvedStartupFile[] = [];

    // Skip layers 1-2 (agent base, profile) — terminal nodes have no agent spec
    // Layer 3: OpenRig culture floor, then the rig-specific overlay.
    files.push(defaultCultureStartupFile());
    if (rigSpec.cultureFile) {
      // The RESOLVED real path is persisted, not the requested one, and delivery/restore read it through the shared guarded
      // reader (guardedRead): a later symlink retarget or FIFO swap cannot slip through. A shipped: culture (workspaces-o9o.52) is
      // recorded as typed under the running install's specs folder, its owner, so re-anchoring follows a moved install.
      const culture = resolveCultureFileWith(this.deps.fsOps.guardedRead, rigSpec.cultureFile, rigRoot);
      if (!culture.ok) throw new Error(culture.message);
      files.push({
        path: rigSpec.cultureFile,
        absolutePath: culture.absolutePath,
        ownerRoot: culture.ownerRoot,
        deliveryHint: "auto",
        required: true,
        appliesOn: ["fresh_start", "restore"],
        guardedRead: true,
      });
    }
    // Layer 4: Rig startup
    if (rigSpec.startup) {
      for (const f of rigSpec.startup.files) {
        files.push({ ...f, absolutePath: nodePath.resolve(rigRoot, f.path), ownerRoot: rigRoot });
      }
    }
    // Layer 5: Pod startup
    if (pod.startup) {
      for (const f of pod.startup.files) {
        files.push({ ...f, absolutePath: nodePath.resolve(rigRoot, f.path), ownerRoot: rigRoot });
      }
    }
    // Layer 6: Member startup
    if (member.startup) {
      for (const f of member.startup.files) {
        files.push({ ...f, absolutePath: nodePath.resolve(rigRoot, f.path), ownerRoot: rigRoot });
      }
    }

    return this.resolveAutoHints(files);
  }

  /**
   * OF-32 seam: one member's node config, resolved exactly as a launch resolves it (agent, profile, rig, pod and
   * member layers; culture; skills). Reads specs and writes nothing, so a fresh seat can re-read its startup
   * policy without launching; first launch, first-start retry and fresh re-read all go through here.
   */
  resolveMemberConfig(input: {
    resolveResult: Extract<ReturnType<typeof resolveAgentRef>, { ok: true }>;
    rigSpec: PodRigSpec;
    rigRoot: string;
    pod: RigSpecPod;
    member: RigSpecPodMember;
    cwdOverride?: string;
  }): ReturnType<typeof resolveNodeConfig> {
    return resolveNodeConfig({
      homedir: this.deps.host.homeDir(),
      env: this.deps.host.environment(),
      pluginHome: this.deps.host.openrigHome(),
      baseSpec: input.resolveResult.resolved,
      importedSpecs: input.resolveResult.imports,
      collisions: input.resolveResult.collisions,
      profileName: input.member.profile,
      specRoot: input.rigRoot,
      cwdOverride: input.cwdOverride,
      member: input.member,
      pod: input.pod,
      rig: input.rigSpec,
      skillsRoot: this.resolveSkillsRoot(), ...this.catalogJudge(),
      ...this.systemWorldResolutionContext(),
    });
  }

  /**
   * OF-32 seam: the startup policy a member's launch persists (projection plan, layered startup files, startup
   * actions including the session identity), built from its resolved config. Reads specs and the projection
   * manifest; writes nothing and launches nothing. `conflictWarnings` are the plan's divergent-target warnings,
   * computed before the Codex skill filter, as a launch reports them. Agent Starter files are not included:
   * the caller resolves them where its launch order requires.
   */
  buildMemberStartup(input: {
    rigId: RigId;
    rigSpec: PodRigSpec;
    rigRoot: string;
    pod: RigSpecPod;
    member: RigSpecPodMember;
    resolveResult: Extract<ReturnType<typeof resolveAgentRef>, { ok: true }>;
    config: Extract<ReturnType<typeof resolveNodeConfig>, { ok: true }>["config"];
    adapter: RuntimeAdapter;
    tmuxSession: string | null;
    sessionName: string;
    force?: boolean;
  }):
    | { ok: false; errors: string[] }
    | { ok: true; plan: ProjectionPlan; resolvedStartupFiles: ResolvedStartupFile[]; startupActions: StartupAction[]; conflictWarnings: string[] } {
    const { resolveResult, adapter } = input;
    // P20 — the projection manifest: consulted so a divergent target is
    // discriminated operator-modified (protect) vs stale-projection (safe
    // overwrite). REAL store-backed lookup on this.db (never a mock/null — the
    // uninjected-service dead-invalidator class the P17 comment below records).
    const projectionManifest = new ProjectionManifestStore(this.db);
    const planResult = planProjection({
      host: this.deps.host,
      config: input.config,
      collisions: resolveResult.collisions,
      fsOps: this.deps.fsOps,
      // P17 (finding A2): the conflict detector's resolver, UNINJECTED since the
      // 4.8 restack dropped the warnings-site threading — without it every entry
      // classified safe_projection and divergent targets overwrote silently.
      // #25: a Claude seat's guidance conflict target is the rig's selected file (rig row,
      // the same source startNode binds for the write). An adapter that writes skills
      // outside the project tree (OMP's seat agent dir) names its own skill target.
      resolveTargetPath: (category, effectiveId, cwd, sourcePath) =>
        input.member.runtime === "codex" && category === "skill"
          ? nodePath.join(cwd, ".agents", "skills", effectiveId, "SKILL.md")
          : category === "skill" && adapter.skillTargetPath
            ? adapter.skillTargetPath(input.tmuxSession, effectiveId)
            : claudeConflictTargetPath(
              category, effectiveId, cwd, sourcePath,
              input.member.runtime === "claude-code" ? this.deps.rigRepo.getRigClaudeManagedBlockFile(input.rigId) ?? undefined : undefined,
            ),
      lastHashLookup: (targetPath) => projectionManifest.lastHash(targetPath),
    });
    if (!planResult.ok) return { ok: false, errors: planResult.errors };
    const conflictWarnings = projectionConflictWarnings(planResult.plan);

    // Codex project() writes plan entries before startup-file delivery. Protect
    // edited skills there too; filtering only startup files is insufficient.
    if (input.member.runtime === "codex" && !input.force) {
      planResult.plan.entries = planResult.plan.entries.filter(
        entry => entry.category !== "skill" || entry.classification !== "operator_conflict",
      );
    }

    const resolvedFiles = this.buildResolvedStartupFiles(
      resolveResult.resolved.spec,
      resolveResult.resolved.sourcePath,
      resolveResult.resolved.spec.profiles[input.member.profile],
      input.rigSpec,
      input.rigRoot,
      input.pod,
      input.member,
    );
    const managedDedupedFiles = this.dedupeProjectedManagedStartupFiles(planResult.plan, resolvedFiles);
    // P20 atom-4 PROTECT: hold back operator-edited skill targets (operator_conflict)
    // so the adapter never overwrites an operator's edit — unless the operator forces
    // it (input.force). The per-conflict warning already tells the operator this.
    const resolvedStartupFiles = filterProtectedProjections(
      managedDedupedFiles,
      planResult.plan,
      { force: input.force },
    ).delivered;
    const startupActions: StartupAction[] = [
      ...input.config.startup.actions,
      this.buildSessionIdentityAction({
        rigName: input.rigSpec.name,
        pod: input.pod,
        member: input.member,
        runtime: input.member.runtime,
        sessionName: input.sessionName,
        resolvedSpecName: input.config.resolvedSpecName,
      }),
    ];
    return { ok: true, plan: planResult.plan, resolvedStartupFiles, startupActions, conflictWarnings };
  }

  /** OF-107: the `rig up` warning for a spec source a later fresh launch will refuse, or null when it is trusted. */
  private untrustedSpecSourceWarning(rigId: RigId, specSource: string): string | null {
    const rig = this.deps.rigRepo.getRig(rigId);
    if (!rig) return null;
    const judged = this.judgeRecordedSpec(specSource, rig);
    if (judged.ok || judged.code === "spec_unreadable") return null;
    return `This rig was started from ${specSource}, which is not a trusted spec source, so a later fresh launch of its seats from the spec (rig seat launch --fresh, or a restore of a seat listed with --fresh) will be refused with startup_source_untrusted (${judged.message}) Your seats are running as launched. Fix: run ${setOff(`rig spec-source set ${shellWord(rigId)} <path-to-a-reviewed-rig.yaml-in-a-trusted-spec-root> --operator <address>`)}, filling in the two placeholders. Or start such a seat from its saved files with ${setOff("--startup-from stored")}.`;
  }

  /** OF-103: the one judgement of a rig's recorded spec source, by the rules `rig spec-source set` applies (a read). */
  private judgeRecordedSpec(specSource: string, rig: { rig: { name: string }; nodes: Array<{ cwd?: string | null }> }) {
    return judgeSpecSource({
      specSource, use: "read", rigName: rig.rig.name, seatFolders: rig.nodes.map((n) => n.cwd).filter((c): c is string => !!c),
      trust: this.deps.specSourceTrust,
    });
  }

  /**
   * OF-107: whether a fresh launch of this rig's seats is refused for want of a trusted spec source
   * (`startup_source_untrusted`). False when none is recorded, when it is trusted, or when it cannot be judged because
   * its file is missing (that is "unavailable", a different refusal). Reads only.
   */
  recordedSpecSourceUntrusted(rigId: RigId): boolean {
    const specSource = this.deps.rigRepo.getRigSpecSource(rigId);
    const rig = specSource ? this.deps.rigRepo.getRig(rigId) : null;
    if (!specSource || !rig || !nodePath.isAbsolute(specSource)) return false;
    const judged = this.judgeRecordedSpec(specSource, rig);
    return !judged.ok && judged.code !== "spec_unreadable";
  }

  /**
   * OF-122: the agent provenance of the persona a seat's `path:`, `shipped:` or `agents-release:` agent_ref reaches now
   * (through the guarded reader, as at first launch). A `local:` ref is relative to a rig root a stored-context launch does not have, so it is
   * not re-read here. Reads only.
   */
  readSeatAgentProvenance(input: { nodeId: NodeId }): { name: string; version: string; hash: string } | null {
    const row = this.deps.db.prepare("SELECT agent_ref FROM nodes WHERE id = ?").get(input.nodeId) as { agent_ref: string | null } | undefined;
    const ref = row?.agent_ref;
    if (!ref) return null;
    // The refresh is only true when the saved files came through the typed path (OF-99 and later): then the launch delivers
    // the release it reaches now. A context saved before OF-99 holds the release's real path and replays that release, so
    // refreshing from the typed path would name a release the seat is not given: it keeps its recorded provenance.
    let typed: string;
    let shipped: ReturnType<typeof resolveAgentRef> | undefined;
    if (ref.startsWith("path:")) typed = nodePath.resolve(ref.slice("path:".length));
    else if (ref.startsWith("shipped:") || ref.startsWith("agents-release:")) {
      // A shipped: or agents-release: ref needs no rig root: it names a folder under a fixed root (the running install, the
      // deployed agents release), recorded as at first launch.
      shipped = resolveAgentRef(ref, nodePath.sep, this.deps.fsOps);
      if (!shipped.ok) return null;
      typed = shipped.resolved.sourcePath;
    } else return null;
    const saved = this.deps.db.prepare("SELECT projection_entries_json, resolved_files_json FROM node_startup_context WHERE node_id = ?")
      .get(input.nodeId) as { projection_entries_json: string; resolved_files_json: string } | undefined;
    if (!saved) return null;
    try {
      const files = JSON.parse(saved.resolved_files_json) as Array<{ ownerRoot?: unknown }>;
      const entries = JSON.parse(saved.projection_entries_json) as Array<{ sourcePath?: unknown }>;
      const throughTyped = [...files.map((f) => f?.ownerRoot), ...entries.map((e) => e?.sourcePath)]
        .some((p) => typeof p === "string" && nodePath.resolve(p) === typed);
      if (!throughTyped) return null;
    } catch { return null; }
    const resolved = shipped ?? resolveAgentRef(ref, nodePath.dirname(typed), this.deps.fsOps);
    return resolved.ok ? { name: resolved.resolved.spec.name, version: resolved.resolved.spec.version, hash: resolved.resolved.hash } : null;
  }

  /**
   * OF-32: re-read one existing agent seat's startup policy from its rig's recorded spec source, as that source
   * is now. The recorded spelling is re-anchored (a shipped spec follows the running install) and its links are
   * followed again, so a library link reaches the release it points at today; relative refs resolve beside the
   * real file, as at first launch. The seat keeps its identity and settings: its runtime, agent ref and profile
   * must still match the spec (a mismatch is refused, never adopted), and its recorded cwd and rig name are used.
   * Reads only; writes nothing and launches nothing.
   */
  /**
   * The member a seat's rig's recorded spec declares for it, read as a fresh launch reads it: the source judged again
   * (OF-103), read through the guarded reader (workspaces-ah4), parsed and validated, and the seat found by its logical id
   * (a surge seat by its base member). A refusal or an undeclared seat is returned as the fresh launch reports it. Reads only.
   */
  private readRecordedSeatMember(rigId: RigId, nodeId: NodeId, specSource: string): RecordedSeatMember | SeatStartupRead {
    const unavailable = (detail: string): SeatStartupRead => startupSourceUnavailable(specSource, detail);
    // A recorded source is always absolute (bootstrap resolves it); a relative one would depend on the daemon's cwd.
    if (!nodePath.isAbsolute(specSource)) return unavailable("it is not an absolute path, so it cannot be located.");
    const rig = this.deps.rigRepo.getRig(rigId);
    const node = rig?.nodes.find((n) => n.id === nodeId);
    if (!rig || !node) return unavailable("the seat no longer exists.");

    // OF-103: the recorded source is judged again here, by the rules `rig spec-source set` applies, because what it names
    // decides the persona this launch delivers. A refusal stops this seat's launch; it never falls back to the stored files
    // by itself (the operator may ask for them with --startup-from stored).
    const judged = this.judgeRecordedSpec(specSource, rig);
    if (!judged.ok && judged.code !== "spec_unreadable") {
      return {
        kind: "refused", code: "startup_source_untrusted", specSource,
        message: `This rig's spec source ${specSource} is not trusted for a fresh launch, so nothing was launched or changed for this seat: ${judged.message}`,
      };
    }

    // workspaces-ah4: read through the spec source port the judge reads with (the guarded reader with SPEC_FILE_KIND in production),
    // so the rule is one at every reader of the recorded spec: a FIFO, a file with more than one hard link or one over the size cap
    // is refused, never read.
    let specPath: string;
    let yaml: string;
    const files = this.deps.specSourceTrust.files;
    try {
      specPath = files.realpath(reanchorShippedSpecPath(specSource));
      yaml = files.readText(specPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return unavailable(code === "ENOENT" ? "the file (or a link on its path) no longer exists."
        : code === SPEC_SOURCE_REFUSED ? `it was refused (${(err as Error).message}).`
        : `it could not be read (${code ?? (err as Error).message}).`);
    }
    let raw: unknown;
    try {
      raw = PodRigSpecCodec.parse(yaml);
    } catch (err) {
      return unavailable(`it no longer parses (${(err as Error).message}).`);
    }
    const validation = PodRigSpecSchema.validate(raw);
    if (!validation.valid) return unavailable(`it no longer validates (${validation.errors.join("; ")}).`);
    // The rig's own name, not the spec's: a project rig is named after its project at launch.
    const rigSpec = { ...PodRigSpecSchema.normalize(raw as Record<string, unknown>), name: rig.rig.name };
    const rigRoot = nodePath.dirname(specPath);

    // A seat the spec does not declare (added with `rig add`, or dropped from the spec) has only its saved context. A surge
    // seat (`<member><N>`, added beside the member it copies) is declared by that member: it runs the member's persona
    // (agent_ref, profile, runtime, startup layers), under its OWN member id, so the identity hint, the canonical session
    // name and the skills owner below are the surge seat's, never the base seat's. Its folder is its recorded cwd (as for
    // every re-read), and its per-seat launch fields (model, effort, Claude home, remote_control, ask_in_modal, code_mode) stay on its
    // node, which this read does not change. Its label is its own too (the one `rig whoami` reports), else the base member's.
    const declared = specMemberForSeat(rigSpec.pods, node.logicalId);
    if (!declared) return { kind: "undeclared", specSource };
    const pod = declared.pod;
    if (declared.surge && !node.cwd) {
      // workspaces-o9o.12: with no recorded folder the launch would take the spec's cwd, which is the BASE member's, so two seats
      // would share one folder and its managed CLAUDE.md / AGENTS.md. No current path records a surge seat without a folder.
      const base = qualifyLogicalId(pod.id, declared.member.id);
      return unavailable(`the surge seat ${node.logicalId} has no recorded folder, so the spec would give it ${base}'s folder, shared with that seat and its managed instruction files. Remove the seat and add it again with a member fragment that gives it its own cwd.`);
    }
    const member: RigSpecPodMember = declared.surge
      ? { ...declared.member, id: node.logicalId.slice(pod.id.length + 1), label: node.label ?? declared.member.label }
      : declared.member;
    return { kind: "member", rig, node, specPath, rigSpec, rigRoot, pod, member };
  }

  /**
   * workspaces-th5v: how a seat's identity differs from the member its recorded spec declares. Runtime and profile compare as
   * written. An agent_ref is the same agent when it is written the same, or when both refs resolve to one real persona folder
   * (links followed): the spec's ref against the spec's real folder, as the launch resolves it, and the seat's recorded ref against
   * that same folder (a `local:` ref on a seat was resolved against its rig's spec folder; `path:`, `shipped:` and
   * `agents-release:` refs need no base). A ref that does not resolve, or reaches another folder, is a changed agent.
   * `personaFolder` is the real folder both refs reached when they are written differently: the persona a launch then reads
   * must be loaded from that same folder (verify-qa F002: a link can be retargeted between the comparison and the read).
   */
  private seatIdentityDrift(member: RigSpecPodMember, node: { runtime?: string | null; agentRef?: string | null; profile?: string | null }, rigRoot: string): { runtime: boolean; drift: string[]; personaFolder: string | null } {
    const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
    const runtime = !same(member.runtime, node.runtime);
    const personaFolder = same(member.agentRef, node.agentRef) ? null : this.sharedPersonaFolder(member.agentRef, node.agentRef, rigRoot);
    const drift = [
      runtime ? `runtime ${member.runtime} (seat: ${node.runtime ?? "none"})` : null,
      !same(member.agentRef, node.agentRef) && personaFolder === null
        ? `agent_ref ${member.agentRef} (seat: ${node.agentRef ?? "none"})` : null,
      !same(member.profile, node.profile) ? `profile ${member.profile} (seat: ${node.profile ?? "none"})` : null,
    ].filter((d): d is string => d !== null);
    return { runtime, drift, personaFolder };
  }

  /** The real folder a path reaches, links followed; null when it does not resolve or the resolver cannot follow links. */
  private realFolder(dir: string): string | null {
    try { return this.deps.fsOps.realpath?.(dir) ?? null; } catch { return null; }
  }

  /** The one real persona folder two agent refs both reach, links followed; null when either does not resolve, they reach different folders, or the resolver cannot follow links. */
  private sharedPersonaFolder(specRef: string | null | undefined, seatRef: string | null | undefined, rigRoot: string): string | null {
    const fsOps = this.deps.fsOps;
    if (!specRef || !seatRef || !fsOps.realpath) return null;
    const real = (ref: string): string | null => {
      const dir = resolveAgentRefDir(ref, rigRoot, fsOps);
      return dir.ok ? this.realFolder(dir.dir) : null;
    };
    const spec = real(specRef);
    return spec !== null && spec === real(seatRef) ? spec : null;
  }

  /** workspaces-th5v: what the cutover recipe for one seat names: this rig's handle, the trusted shared-docs rigs folder and the seat as it runs. */
  private cutoverRecipeFor(rig: { rig: { id: RigId; name: string } }, node: { logicalId: LogicalId; runtime?: string | null; agentRef?: string | null; profile?: string | null }): CutoverRecipeInput {
    return {
      rigHandle: rigAdviceHandle(this.deps.rigRepo, rig.rig.id, rig.rig.name), rigName: rig.rig.name, logicalId: node.logicalId,
      sharedDocsRigsRoot: this.deps.specSourceTrust.exactDepthRoot?.() ?? null,
      seat: { runtime: node.runtime ?? null, agentRef: node.agentRef ?? null, profile: node.profile ?? null },
    };
  }

  /**
   * workspaces-th5v: after `rig add`, the note that a fresh launch of the added seat will refuse, because its rig's recorded spec
   * declares it with another runtime, agent or profile, and what to do about it. Null when the spec declares it as it is, does
   * not declare it, or cannot be read (a fresh launch reports those itself). Reads only.
   */
  cutoverNote(rigId: RigId, nodeId: NodeId): string | null {
    const specSource = this.deps.rigRepo.getRigSpecSource(rigId);
    if (!specSource) return null;
    const recorded = this.readRecordedSeatMember(rigId, nodeId, specSource);
    if (recorded.kind !== "member") return null;
    const identity = this.seatIdentityDrift(recorded.member, recorded.node, recorded.rigRoot);
    if (identity.drift.length === 0) return null;
    const head = `startup_source_changed: this rig's recorded spec source ${specSource} declares ${recorded.node.logicalId} with ${identity.drift.join(", ")}, so a fresh launch of this seat will refuse until they match.`;
    // The stored route is offered only when it would launch (DDD review Q002, verify-qa N2): the same rule a fresh launch's
    // advice asks (storedReplayRefusal), over the context rig add's launch saved, read through the port.
    const stored: StoredStartupRead = this.deps.storedStartupContext?.(nodeId, recorded.node.cwd ?? ".")
      ?? { ok: false, refusal: { ok: false, code: "startup_context_missing", message: "this daemon cannot read the seat's saved startup context here" } };
    const storedWithheld = storedReplayWithheld(storedReplayRefusal(stored, recorded.node.runtime ?? null));
    const recipe = cutoverSpecRecipe({ ...this.cutoverRecipeFor(recorded.rig, recorded.node), storedWithheld });
    return identity.runtime
      ? `${head} rig seat apply-spec cannot change a runtime. ${recipe}`
      : `${head} To adopt the spec's agent_ref and profile instead, run rig seat apply-spec on this seat (dry run first, then --yes). ${recipe}`;
  }

  async readSeatStartupFromSpec(input: { rigId: RigId; nodeId: NodeId; adapter: RuntimeAdapter; sessionName: string }): Promise<SeatStartupRead> {
    const specSource = this.deps.rigRepo.getRigSpecSource(input.rigId);
    if (!specSource) return { kind: "unrecorded" };
    const unavailable = (detail: string): SeatStartupRead => startupSourceUnavailable(specSource, detail);
    const changed = (detail: string, cutover?: CutoverRecipeInput): SeatStartupRead => ({
      kind: "refused", code: "startup_source_changed", specSource,
      message: `This rig's spec source ${specSource} no longer matches this seat: ${detail}`,
      ...(cutover ? { cutover } : {}),
    });
    const recorded = this.readRecordedSeatMember(input.rigId, input.nodeId, specSource);
    if (recorded.kind !== "member") return recorded;
    const { rig, node, specPath, rigSpec, rigRoot, pod, member } = recorded;
    const identity = this.seatIdentityDrift(member, node, rigRoot);
    if (identity.drift.length > 0) {
      // workspaces-th5v: apply-spec rewrites only agent_ref and profile, so a runtime drift is told the routes that work.
      return identity.runtime
        ? changed(`it now declares ${identity.drift.join(", ")}; a fresh launch never changes a seat's identity, and rig seat apply-spec cannot change a runtime.`, this.cutoverRecipeFor(rig, node))
        : changed(`it now declares ${identity.drift.join(", ")}; a fresh launch never changes a seat's identity. To adopt the spec's agent_ref and profile, run rig seat apply-spec on this seat (dry run first, then --yes).`);
    }

    // OF-71: a builtin:terminal seat has no agent to resolve ("Cannot resolve agent_ref" for any non local:/path: ref).
    // Like first launch (processTerminalMember), it takes the terminal path: no agent, profile, starter or skills.
    const isTerminal = member.agentRef === "builtin:terminal";
    let agentConfig: ResolvedNodeConfig | null = null;
    let startup: { plan: ProjectionPlan; resolvedStartupFiles: ResolvedStartupFile[]; startupActions: StartupAction[]; conflictWarnings: string[] };
    if (isTerminal) {
      const terminalStartup = resolveStartup({
        specStartup: { files: [], actions: [] },
        profileStartup: undefined,
        rigCultureFile: rigSpec.cultureFile,
        rigStartup: rigSpec.startup,
        podStartup: pod.startup,
        memberStartup: member.startup,
        operatorStartup: undefined,
      });
      startup = {
        plan: { entries: [], startup: { files: [], actions: [] }, diagnostics: [], conflicts: [], noOps: [], runtime: "terminal", cwd: resolveLaunchCwd(member.cwd, rigRoot, this.deps.host, node.cwd ?? undefined) },
        resolvedStartupFiles: this.buildTerminalResolvedStartupFiles(rigSpec, rigRoot, pod, member),
        startupActions: terminalStartup.actions,
        conflictWarnings: [],
      };
    } else {
      const resolveResult = resolveAgentRef(member.agentRef, rigRoot, this.deps.fsOps);
      if (!resolveResult.ok) return unavailable(`its agent ${member.agentRef} does not resolve (${agentRefFailureMessage(resolveResult)}).`);
      const config = this.resolveMemberConfig({ resolveResult, rigSpec, rigRoot, pod, member, cwdOverride: node.cwd ?? undefined });
      if (!config.ok) return unavailable(`its configuration does not resolve (${config.errors.join("; ")}).`);
      const built = this.buildMemberStartup({
        rigId: input.rigId, rigSpec, rigRoot, pod, member, resolveResult, config: config.config,
        adapter: input.adapter, tmuxSession: input.sessionName, sessionName: input.sessionName,
      });
      if (!built.ok) return unavailable(`its projection plan does not resolve (${built.errors.join("; ")}).`);
      // verify-qa F002: the refs were judged the same agent by the folder they reached; the persona just read must come from it.
      // This covers the comparison-to-read window only. The plan keeps the folder as typed and the adapters read its files
      // later, so a link retargeted after this check is window (3) of OF-101 in agent-ref-guard.ts, accepted (workspaces-0i8n).
      if (identity.personaFolder !== null) {
        const read = this.realFolder(resolveResult.resolved.sourcePath);
        if (read !== identity.personaFolder) {
          return changed(`its agent ${member.agentRef} reached ${identity.personaFolder}, the seat's ${node.agentRef ?? "none"}, when compared, but the persona read for this launch is at ${read ?? "a folder that does not resolve"}; the folder changed in between, so nothing is launched.`);
        }
      }
      agentConfig = config.config;
      startup = built;
    }
    let starterFiles: ResolvedStartupFile[] = [];
    if (member.starterRef && !isTerminal) {
      const { AgentStarterResolver } = await import("./agent-starter-resolver.js");
      try {
        starterFiles = new AgentStarterResolver({ host: this.deps.host, env: this.deps.env }).resolveStarter(member.starterRef.name).files;
      } catch (err) {
        return unavailable(`its Agent Starter does not resolve (${(err as Error).message}).`);
      }
    }
    // The checks first launch runs before anything starts (culture file guard, session names, cwd, runtime
    // probes), for this seat only: a sibling's problem is not this seat's. A failure here refuses before any stop.
    const preflight = await preflightValidatedSpec(
      { ...rigSpec, pods: [{ ...pod, members: [member], edges: [] }], edges: [] },
      {
        host: this.deps.host, rigRoot, fsOps: this.deps.fsOps, skillsRoot: this.resolveSkillsRoot(), ...this.catalogJudge(), ...this.systemWorldResolutionContext(),
        cwdOverride: node.cwd ?? undefined, rigNameOverride: rig.rig.name, specDecidesSeatCwd: false,
        // A project rig's own missing workspace is made again by the launch (launchNode, same strict rule), so it is not a refusal here.
        ...(node.cwd && projectRigWorkspaceRecreatable(rig.rig.name, node.logicalId, node.cwd) ? { cwdsCreatedByLaunch: [node.cwd] } : {}),
        inheritedPermissionPolicy: this.inheritedPermissionPolicy(input.rigId), exec: this.deps.exec, probeSeatRuntime: this.deps.probeSeatRuntime,
      },
    );
    if (!preflight.ready) {
      // The fresh preflight judges the seat's RECORDED folder, which no command changes, so it is told the spec does
      // not decide the folder (specDecidesSeatCwd above) and offers no "or change the seat's cwd" (OF-79 N2-2, OF-81).
      const refused = unavailable(`it does not pass the launch preflight (${preflight.errors.join("; ")}).`);
      // A missing seat folder is not a spec problem: restoring the spec cannot fix it, and the stored-files route skips
      // this check, so it would start the seat in $HOME. Say what does fix it.
      const fault = node.cwd ? getSeatCwdFault(node.cwd) : null;
      if (refused.kind === "refused" && node.cwd && fault) {
        // The fresh preflight judges the seat's recorded folder, not the spec's cwd, and no command changes that record:
        // the only fix is on disk.
        refused.guidance = `${seatCwdFixAdvice(node.cwd, fault)}, then run the fresh launch again. The seat's saved startup files are not a way around this: every launch checks the folder.`;
      }
      return refused;
    }
    const resolvedStartupFiles = [...starterFiles, ...startup.resolvedStartupFiles];
    // A required file a fresh start would deliver must exist now, not fail after the live occupant is stopped.
    const missing = resolvedStartupFiles.find((f) => f.required && f.appliesOn.includes("fresh_start") && !fs.existsSync(f.absolutePath));
    if (missing) return unavailable(`its required startup file ${missing.path} (${missing.absolutePath}) does not exist.`);
    // OF-32 N6: the re-read release's skills, reconciled as first launch reconciles them. Checked here, before anything
    // is stopped; the caller applies them once it has cleared the way to launch.
    const skills = agentConfig ? this.seatSkillProjection(agentConfig, deriveCanonicalSessionName(pod.id, member.id, rigSpec.name)) : null;
    const skillCheck = skills ? this.reconcileSeatSkills(skills, false) : null;
    if (skills && skillCheck && !skillCheck.ok) return unavailable(`its skills cannot be projected into ${skills.cwd} (${skillCheck.error}).`);
    return {
      kind: "spec",
      specSource,
      specPath,
      plan: startup.plan,
      resolvedStartupFiles,
      startupActions: startup.startupActions,
      // A terminal seat has no agent spec, so first launch records no provenance for it either.
      ...(agentConfig ? { resolvedSpec: { name: agentConfig.resolvedSpecName, version: agentConfig.resolvedSpecVersion, hash: agentConfig.resolvedSpecHash } } : {}),
      warnings: [...(agentConfig?.skillWarnings ?? []), ...startup.conflictWarnings, ...preflight.warnings],
      skills,
      ...(skillCheck?.ok && skillCheck.topologySelection ? { skillSelection: skillCheck.topologySelection } : {}),
    };
  }

  private buildResolvedStartupFiles(
    agentSpec: { startup: { files: StartupFile[] } },
    agentSourcePath: string,
    profile: { startup?: { files: StartupFile[] } } | undefined,
    rigSpec: PodRigSpec,
    rigRoot: string,
    pod: RigSpecPod,
    member: RigSpecPodMember,
  ): ResolvedStartupFile[] {
    const files: ResolvedStartupFile[] = [];
    // nodePath imported at top level (ESM)

    // 1. Agent base startup
    for (const f of agentSpec.startup.files) {
      files.push({ ...f, absolutePath: nodePath.resolve(agentSourcePath, f.path), ownerRoot: agentSourcePath });
    }
    // 2. Profile startup
    if (profile?.startup) {
      for (const f of profile.startup.files) {
        files.push({ ...f, absolutePath: nodePath.resolve(agentSourcePath, f.path), ownerRoot: agentSourcePath });
      }
    }
    // 3. OpenRig culture floor, then the rig-specific overlay.
    files.push(defaultCultureStartupFile());
    if (rigSpec.cultureFile) {
      // The RESOLVED real path is persisted, not the requested one, and delivery/restore read it through the shared guarded
      // reader (guardedRead): a later symlink retarget or FIFO swap cannot slip through. A shipped: culture (workspaces-o9o.52) is
      // recorded as typed under the running install's specs folder, its owner, so re-anchoring follows a moved install.
      const culture = resolveCultureFileWith(this.deps.fsOps.guardedRead, rigSpec.cultureFile, rigRoot);
      if (!culture.ok) throw new Error(culture.message);
      files.push({
        path: rigSpec.cultureFile,
        absolutePath: culture.absolutePath,
        ownerRoot: culture.ownerRoot,
        deliveryHint: "auto",
        required: true,
        appliesOn: ["fresh_start", "restore"],
        guardedRead: true,
      });
    }
    // 4. Rig startup
    if (rigSpec.startup) {
      for (const f of rigSpec.startup.files) {
        files.push({ ...f, absolutePath: nodePath.resolve(rigRoot, f.path), ownerRoot: rigRoot });
      }
    }
    // 5. Pod startup
    if (pod.startup) {
      for (const f of pod.startup.files) {
        files.push({ ...f, absolutePath: nodePath.resolve(rigRoot, f.path), ownerRoot: rigRoot });
      }
    }
    // 6. Member startup
    if (member.startup) {
      for (const f of member.startup.files) {
        files.push({ ...f, absolutePath: nodePath.resolve(rigRoot, f.path), ownerRoot: rigRoot });
      }
    }

    // 7. Built-in OpenRig onboarding overlay (appended last, does not replace agent guidance)
    const onboardingPath = nodePath.resolve(import.meta.dirname, "../../assets/guidance/openrig-start.md");
    files.push({
      path: "openrig-start.md",
      absolutePath: onboardingPath,
      ownerRoot: nodePath.resolve(import.meta.dirname, "../../assets"),
      deliveryHint: "guidance_merge",
      required: false,
      appliesOn: ["fresh_start", "restore"],
    });

    if (this.deps.onboardingEnabledResolver?.() ?? true) {
      const assetsRoot = nodePath.resolve(import.meta.dirname, "../../assets");
      files.push(
        {
          path: "openrig-onboarding-01.md",
          absolutePath: nodePath.resolve(import.meta.dirname, "../../assets/onboarding/01-world-and-purpose.md"),
          ownerRoot: assetsRoot,
          deliveryHint: "guidance_merge",
          required: true,
          appliesOn: ["fresh_start"],
        },
        {
          path: "openrig-onboarding-02.md",
          absolutePath: nodePath.resolve(import.meta.dirname, "../../assets/onboarding/02-self-and-competent-action.md"),
          ownerRoot: assetsRoot,
          deliveryHint: "guidance_merge",
          required: true,
          appliesOn: ["fresh_start"],
        },
      );
    }

    return this.resolveAutoHints(files);
  }

  private dedupeProjectedManagedStartupFiles(
    plan: ProjectionPlan,
    files: ResolvedStartupFile[],
  ): ResolvedStartupFile[] {
    const projectedManagedGuidancePaths = new Set(
      plan.entries
        .filter((entry) => entry.category === "guidance" && entry.mergeStrategy === "managed_block")
        .map((entry) => entry.absolutePath),
    );
    return files.filter((file) => {
      if (file.deliveryHint !== "guidance_merge") {
        return true;
      }
      return !projectedManagedGuidancePaths.has(file.absolutePath);
    });
  }

  private buildSessionIdentityAction(input: {
    rigName: string;
    pod: RigSpecPod;
    member: RigSpecPodMember;
    runtime: string;
    sessionName: string;
    resolvedSpecName?: string | null;
  }): StartupAction {
    const lines = [
      input.sessionName,
      "OpenRig session identity:",
      `- rig: ${input.rigName}`,
      `- pod: ${input.pod.id}`,
      `- pod_label: ${input.pod.label}`,
      `- member: ${input.member.id}`,
      input.member.label ? `- member_label: ${input.member.label}` : null,
      `- logical_id: ${input.pod.id}.${input.member.id}`,
      input.resolvedSpecName ? `- agent_spec: ${input.resolvedSpecName}` : null,
      `- runtime: ${input.runtime}`,
      `- session: ${input.sessionName}`,
      "This is your startup identity hint. For durable identity recovery after compaction, run:",
      "  rig whoami --json",
      "That command returns your full topology context: rig, pod, peers, edges, and transcript path.",
      "If its peersNote says some peers are not shown, rig whoami --json --all-peers lists them all.",
    ].filter((line): line is string => Boolean(line));

    return {
      type: "send_text",
      value: lines.join("\n"),
      phase: "after_ready",
      appliesOn: ["fresh_start", "restore"],
      idempotent: true,
      builtin: "session_identity",
    };
  }

  /**
   * Resolve any remaining 'auto' delivery hints to concrete hints at plan time.
   * Uses the shared resolveConcreteHint resolver (single source of truth).
   * After this, no file should have deliveryHint === 'auto'.
   */
  private resolveAutoHints(files: ResolvedStartupFile[]): ResolvedStartupFile[] {
    return files.map((f) => {
      if (f.deliveryHint !== "auto") return f;
      try {
        const content = f.guardedRead ? readGuardedStartupFileWith(this.deps.fsOps.guardedRead, f) : this.deps.fsOps.readFile(f.absolutePath);
        return { ...f, deliveryHint: resolveConcreteHint(f.path, content) };
      } catch {
        // If file can't be read, default to send_text (safest — delivered after harness ready)
        return { ...f, deliveryHint: "send_text" as const };
      }
    });
  }
}

/** A member's `claude_config_dir` in canonical form (value undefined when the member declares none). */
function memberClaudeConfigDir(raw: string | undefined, env: HostEnvVars): { ok: true; value: string | undefined } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  const result = normalizeClaudeConfigDir(raw, daemonHomeForClaudeConfigDir(env));
  return result.ok ? { ok: true, value: result.value } : result;
}

/** A retried member's `claude_config_dir` against the retained seat's, both canonical. */
function retainedClaudeConfigDirAgrees(raw: string | undefined, retained: string | undefined, env: HostEnvVars): boolean {
  const declared = memberClaudeConfigDir(raw, env);
  return declared.ok && (declared.value ?? null) === (retained ?? null);
}

export type InstantiateOutcome =
  | { ok: true; result: InstantiateResult }
  | { ok: false; code: "validation_failed"; errors: string[] }
  | { ok: false; code: "preflight_failed"; errors: string[]; warnings: string[] }
  // workspaces-o9o.3: `paneTails` holds the failed seats' pane tails, TRANSIENT: bootstrap persists `message`
  // (bootstrap.failed), so the tails never go into it; they reach the caller in the import_rig stage detail.
  | { ok: false; code: "instantiate_error"; message: string; paneTails?: { logicalId: LogicalId; paneTail: string }[] }
  | { ok: false; code: "cycle_error"; message: string }
  | { ok: false; code: "service_boot_failed"; message: string }
  | { ok: false; code: "compose_project_conflict"; message: string }
  // S5b (OPR.0.5.4.11) — the running-name guard refusal: a same-name rig is
  // RUNNING, so instantiation refuses before any create/launch. The message
  // teaches the running rig's identity and the supported alternatives.
  // (Additive variant per orch-lead territory ruling on row r054-s5b-build.)
  | { ok: false; code: "rig_name_running"; message: string; runningRig: { id: RigId; name: string; runningSessionCount: number } }
  // #141: an unarchived same-name rig exists but could not be confirmed stopped, so the YAML import
  // neither archives it nor creates another same-name generation beside it.
  | { ok: false; code: "generation_unconfirmed"; message: string }
  // OPR.0.3.2.CT (conveyor-trust-minimal-fix):
  // When every launched node reaches a recoverable attention_required
  // state (e.g., workspace-trust prompt), do NOT tear the rig down.
  // The rig + sessions are preserved, listable, and approvable; the
  // operator's path is "approve trust → resume". `attentionNodes`
  // carries the actionable per-node detail for the route's 3-part
  // error response.
  | {
      ok: false;
      code: "attention_required";
      message: string;
      rigId: RigId;
      attentionNodes: AttentionNode[];
      /** #141: notices that must reach the user even though the import stopped for attention. */
      warnings?: string[];
      /** workspaces-o9o.89: the seats' launch pane tails (redacted), TRANSIENT as in instantiate_error: callers show them
       *  and never store them; never inside `message` or `attentionNodes`. */
      paneTails?: { logicalId: LogicalId; paneTail: string }[];
    };

export interface InstantiateResult {
  rigId: RigId;
  specName: string;
  specVersion: string;
  // Per-node startup status — `launched` and `failed` are the legacy
  // terminal states; `attention_required` (OPR.0.3.2.CT) marks a
  // recoverable parked node awaiting operator action (e.g., trust
  // approval). The session row's startup_status carries the same
  // signal so `rig ps` surfaces it.
  //
  // `sessionName` + `evidence` carry runtime detail needed by
  // BootstrapOrchestrator to construct AttentionNode[] for the mixed
  // launched+attention_required path (the route's 3-part error
  // response needs sessionName for the tmux-attach hint). Optional
  // because legacy callers don't supply them on terminal-only paths.
  nodes: {
    logicalId: LogicalId;
    status: "launched" | "failed" | "attention_required";
    error?: string;
    sessionName?: SessionName;
    evidence?: string;
    /** workspaces-o9o.3: a failed startup's pane tail (redacted), TRANSIENT: responses only, never `error`. */
    paneTail?: string;
  }[];
  warnings?: string[];
}
