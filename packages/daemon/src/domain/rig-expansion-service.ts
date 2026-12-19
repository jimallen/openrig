import type { RigRepository } from "./rig-repository.js";
import type { EventBus } from "./event-bus.js";
import type { NodeLauncher } from "./node-launcher.js";
import type { PodRigInstantiator } from "./rigspec-instantiator.js";
import type { SessionRegistry } from "./session-registry.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import { archivedRigRefusal } from "./archived-rig.js";
import { fragmentRelaunchChecksRefusal } from "./relaunch-checks.js";
import type { SessionName } from "./session-name.js";
import type { SessionSourceSpec } from "./session-source-types.js";
import { admitSeats, type SeatAdmission } from "./seat-tasks/ports.js";

import { resolveRigSpecForHost } from "./rigspec-schema.js";

interface RigExpansionServiceDeps {
  rigRepo: RigRepository;
  eventBus: EventBus;
  nodeLauncher: NodeLauncher;
  podInstantiator: PodRigInstantiator;
  sessionRegistry: SessionRegistry;
  /** workspaces-gy8r: every seat an expansion adds is admitted for the request's task. Absent, every expansion is refused (fail closed). */
  seatAdmission?: SeatAdmission;
}

/**
 * Orchestrates live rig expansion by composing PodRigInstantiator.materialize()
 * for topology persistence and NodeLauncher for launching new nodes.
 */
export class RigExpansionService {
  private deps: RigExpansionServiceDeps;

  constructor(deps: RigExpansionServiceDeps) {
    this.deps = deps;
  }

  /** Fragments cannot persist relaunch checks into the recorded rig spec. */
  fragmentRefusal(members: unknown): string | null {
    return fragmentRelaunchChecksRefusal(members, "expansion");
  }

  async expand(request: ExpansionRequest): Promise<ExpansionResult> {
    const relaunchRefusal = this.fragmentRefusal(request.pod.members);
    if (relaunchRefusal) return { ok: false, code: "validation_failed", error: relaunchRefusal };
    // 1. Validate rig exists
    const rig = this.deps.rigRepo.getRig(request.rigId);
    if (!rig) {
      return { ok: false, code: "rig_not_found", error: `Rig "${request.rigId}" not found` };
    }
    // workspaces-43k2.19: an archived rig runs nothing, so it takes no new pod.
    const archived = archivedRigRefusal(this.deps.rigRepo, request.rigId);
    if (archived) return { ok: false, code: archived.code, error: archived.message };

    // 2. Build the one-pod spec as a structured OBJECT (OPR.0.3.3.24: no
    // synthetic-spec YAML round-trip). It flows through the materialize
    // structured-front (validate + preflight + persistence core) and the launch
    // core directly.
    const pod = request.pod;
    const specObject = this.buildExpansionSpecObject(rig.rig.name, pod, request.crossPodEdges, request.hosts);

    // A declared Codex MCP server is read by `rig seat set-mcp` from the rig's recorded spec file, which an
    // expansion fragment never reaches; accepting it here would record a declaration nothing can use.
    // Check both raw expansion members and overlay-resolved members (when `hosts:` overlays are supplied).
    const withMcp: Set<string> = new Set(
      pod.members.filter((m) => "mcpServers" in m && m.mcpServers !== undefined).map((m) => m.id),
    );
    if (request.hosts !== undefined) {
      const hostSelector = typeof this.deps.podInstantiator.resolveSpecHostSelector === "function" ? this.deps.podInstantiator.resolveSpecHostSelector() : {};
      const preResolved = resolveRigSpecForHost(specObject, hostSelector);
      if (preResolved.ok) {
        for (const resolvedPod of preResolved.spec.pods) {
          for (const m of resolvedPod.members) {
            if (m.mcpServers !== undefined) withMcp.add(m.id);
          }
        }
      }
    }
    if (withMcp.size > 0) {
      return { ok: false, code: "validation_failed", error: `mcp_servers cannot be added by expansion (member ${[...withMcp].join(", ")}): declare the server in the rig's spec file, which rig seat set-mcp reads` };
    }

    // 3. Materialize topology (suppress rig.imported event)
    const materializeResult = await this.deps.podInstantiator.materializeStructured(
      specObject,
      request.rigRoot ?? ".",
      {
        targetRigId: request.rigId,
        suppressSummaryEvent: true,
        // workspaces-gy8r: one task for every new seat, each admitted by name before anything is created; a refusal creates nothing.
        admitSeats: (seats) => admitSeats(seats, request.task, this.deps.seatAdmission),
      },
    );

    if (!materializeResult.ok) {
      const code = materializeResult.code;
      const message = "message" in materializeResult
        ? materializeResult.message
        : "errors" in materializeResult
          ? materializeResult.errors.join("; ")
          : "materialization failed";
      return { ok: false, code, error: message };
    }

    // 4. Find the newly created pod and nodes
    const updatedRig = this.deps.rigRepo.getRig(request.rigId);
    if (!updatedRig) {
      throw new Error(`Rig "${request.rigId}" not found after expansion materialization`);
    }
    const newNodes = materializeResult.result.nodes;
    const newPod = updatedRig.nodes
      .filter((n) => newNodes.some((nn) => nn.logicalId === n.logicalId))
      .map((n) => n.podId)
      .find((id) => id !== null);

    const podId = newPod ?? "";
    const podNamespace = pod.id;

    // 5. Launch and fully start the newly created nodes via the launch core on
    // the structured spec (no YAML round-trip; resolveRigSpecForHost is pure).
    const hostSelector = typeof this.deps.podInstantiator.resolveSpecHostSelector === "function" ? this.deps.podInstantiator.resolveSpecHostSelector() : {};
    const resolvedSpec = resolveRigSpecForHost(specObject, hostSelector);
    if (!resolvedSpec.ok) {
      return { ok: false, code: resolvedSpec.error, error: resolvedSpec.message };
    }
    const launchOutcome = await this.deps.podInstantiator.launchValidatedSpec(
      resolvedSpec.spec,
      request.rigRoot ?? ".",
      request.rigId,
    );
    if (!launchOutcome.ok) {
      const message = "message" in launchOutcome
        ? launchOutcome.message
        : "errors" in launchOutcome
          ? launchOutcome.errors.join("; ")
          : "launch failed";
      return { ok: false, code: launchOutcome.code, error: message };
    }

    const nodeOutcomes: ExpansionNodeOutcome[] = launchOutcome.result.nodes.map((node) => ({
      logicalId: node.logicalId,
      nodeId: node.nodeId,
      status: node.status,
      error: node.error,
      sessionName: node.sessionName,
    }));
    const warnings = [
      ...(materializeResult.result.warnings ?? []),
      ...(launchOutcome.result.warnings ?? []),
    ];
    const retryTargets = nodeOutcomes
      .filter((node) => node.status === "failed")
      .map((node) => node.logicalId);

    // 6. Determine overall status
    const launched = nodeOutcomes.filter((n) => n.status === "launched").length;
    const failed = nodeOutcomes.filter((n) => n.status === "failed").length;
    const status: "ok" | "partial" | "failed" = failed === 0 ? "ok" : launched > 0 ? "partial" : "failed";

    // 7. Emit rig.expanded event
    this.deps.eventBus.emit({
      type: "rig.expanded",
      rigId: request.rigId,
      podId,
      podNamespace,
      nodes: nodeOutcomes,
      status,
    });

    return {
      ok: true,
      status,
      podId,
      podNamespace,
      nodes: nodeOutcomes,
      warnings,
      retryTargets,
    };
  }

  private buildExpansionSpecObject(
    rigName: string,
    pod: ExpansionRequest["pod"],
    crossPodEdges?: ExpansionRequest["crossPodEdges"],
    hosts?: unknown,
  ): Record<string, unknown> {
    const syntheticSpec: Record<string, unknown> = {
      version: "0.2",
      name: rigName,
      pods: [
        {
          id: pod.id,
          label: pod.label,
          ...(pod.summary ? { summary: pod.summary } : {}),
          members: pod.members.map((member) => ({
            id: member.id,
            runtime: member.runtime,
            ...("agentRef" in member && member.agentRef !== undefined ? { agent_ref: member.agentRef } : {}),
            ...(member.profile ? { profile: member.profile } : {}),
            ...("codexConfigProfile" in member && member.codexConfigProfile !== undefined ? { codex_config_profile: member.codexConfigProfile } : {}),
            // OPR.0.4.8.3 Seam B: permission_policy rides the fragment→spec map like role.
            // R2 (4ac243c3): PRESENCE-preserving — present-invalid values (null, …) flow
            // to the canonical validator; only a truly absent key is omitted.
            ...("permissionPolicy" in member && member.permissionPolicy !== undefined
              ? { permission_policy: member.permissionPolicy }
              : {}),
            // remote_control: PRESENCE-preserving like permission_policy -- a present-invalid value
            // reaches the canonical validator and rejects there; only an absent key is omitted.
            ...("remoteControl" in member && member.remoteControl !== undefined ? { remote_control: member.remoteControl } : {}),
            ...("chrome" in member && member.chrome !== undefined ? { chrome: member.chrome } : {}),
            // ask_in_modal: PRESENCE-preserving like remote_control; the canonical validator owns the checks.
            ...("askInModal" in member && member.askInModal !== undefined ? { ask_in_modal: member.askInModal } : {}),
            // code_mode: the same (workspaces-o9o.123).
            ...("codeMode" in member && member.codeMode !== undefined ? { code_mode: member.codeMode } : {}),
            // claude_config_dir: PRESENCE-preserving like remote_control; the canonical validator owns the checks.
            ...("claudeConfigDir" in member && member.claudeConfigDir !== undefined ? { claude_config_dir: member.claudeConfigDir } : {}),
            // Preserve a retired block only so canonical validation rejects it.
            ...("pda" in member && member.pda !== undefined ? { pda: member.pda } : {}),
            // env_passthrough: PRESENCE-preserving RAW carry -- a present-invalid list reaches the canonical
            // validator and rejects there; only an absent key is omitted.
            ...("envPassthrough" in member && member.envPassthrough !== undefined ? { env_passthrough: member.envPassthrough } : {}),
            // model_overrides (OF-270): PRESENCE-preserving RAW carry like env_passthrough; the canonical validator owns the checks.
            ...("modelOverrides" in member && member.modelOverrides !== undefined ? { model_overrides: member.modelOverrides } : {}),
            // pi (OF-279): PRESENCE-preserving RAW carry like model_overrides; the canonical validator owns the checks.
            ...("pi" in member && member.pi !== undefined ? { pi: member.pi } : {}),
            ...(member.cwd ? { cwd: member.cwd } : {}),
            ...(member.model ? { model: member.model } : {}),
            ...(member.effort ? { effort: member.effort } : {}),
            // OPR.0.4.6.FAC1: role rides the fragment→spec map (a
            // provided role must never be silently dropped here).
            // PRESENCE, not truthiness: role "" / null must reach the canonical validator.
            ...("role" in member && member.role !== undefined ? { role: member.role } : {}),
            ...("restorePolicy" in member && member.restorePolicy !== undefined ? { restore_policy: member.restorePolicy } : {}),
            ...(member.label ? { label: member.label } : {}),
            // compaction_strategy / mechanic / startup: PRESENCE-preserving RAW carry, like role and
            // remote_control -- present-invalid values reach the canonical validator and reject there.
            ...("compactionStrategy" in member && member.compactionStrategy !== undefined ? { compaction_strategy: member.compactionStrategy } : {}),
            ...("mechanic" in member && member.mechanic !== undefined ? { mechanic: member.mechanic } : {}),
            ...("startup" in member && member.startup !== undefined ? { startup: member.startup } : {}),
            // OPR.0.5.6.3 repair amendment: session_source is carried FAITHFULLY —
            // the route already normalizes valid shapes to the typed spec (whose
            // field names are identical in snake_case form), and a present-INVALID
            // value rides through RAW so the ONE canonical RigSpec validator
            // rejects it structurally. A field-by-field re-map here was the
            // original drop site (ref.version, wave-1 R2) and would crash on
            // preserved-raw input; a faithful carry has no field list to forget.
            // KEY PRESENCE, never truthiness, governs emission: null/false/
            // primitive raw values must not vanish before canonical validation.
            ...("sessionSource" in member ? { session_source: member.sessionSource } : {}),
            // Faithful carry (presence, like session_source): a malformed starter_ref rides RAW to the
            // canonical validator; a valid one is re-normalized by the schema to { name }.
            ...("starterRef" in member && member.starterRef !== undefined ? { starter_ref: member.starterRef } : {}),
          })),
          edges: pod.edges.map((edge) => ({
            kind: edge.kind,
            from: edge.from,
            to: edge.to,
          })),
        },
      ],
      edges: (crossPodEdges ?? []).map((edge) => ({
        kind: edge.kind,
        from: edge.from,
        to: edge.to,
      })),
      ...(hosts !== undefined ? { hosts } : {}),
    };

    return syntheticSpec;
  }
}

export interface ExpansionNodeOutcome {
  logicalId: LogicalId;
  nodeId: string; // "" for a member that never got a node: a sentinel, not an id
  // OPR.0.3.2.CT — `attention_required` is a recoverable parked state
  // (e.g., workspace-trust prompt awaiting operator action). The
  // session row's startup_status carries the same signal so `rig ps`
  // surfaces it. Distinct from `failed` (terminal).
  status: "launched" | "failed" | "attention_required";
  error?: string | undefined;
  sessionName?: SessionName | undefined;
}

export interface ExpansionRequest {
  rigId: RigId;
  pod: ExpansionPodFragment;
  crossPodEdges?: { from: string; to: string; kind: string }[] | undefined;
  rigRoot?: string | undefined;
  /** workspaces-gy8r: the open task every seat this expansion adds is for (`rig expand --task`, `rig grow --new-pod --task`). Unchecked here: admission validates it. */
  task?: unknown;
  /** workspaces-j6qm: optional per-host runtime overlay block, validated and resolved through resolveRigSpecForHost. */
  hosts?: unknown;
}

export type ExpansionResult =
  | { ok: true; status: "ok" | "partial" | "failed"; podId: string; podNamespace: string; nodes: ExpansionNodeOutcome[]; warnings: string[]; retryTargets: string[] }
  | { ok: false; code: string; error: string };

// -- Expansion types --

export interface ExpansionPodFragment {
  id: string;
  label: string;
  summary?: string | undefined;
  members: {
    id: string;
    runtime: string;
    agentRef?: unknown;
    profile?: string | undefined;
    cwd?: string | undefined;
    model?: string | undefined;
    effort?: string | undefined;
    codexConfigProfile?: unknown;
    /** `mcp_servers`: carried RAW so presence is never erased; expansion refuses it (see rig-expansion-service). */
    mcpServers?: unknown;
    /** OPR.0.4.8.3 Seam B: per-seat permission_policy REF — threaded through the
     *  expansion ingress exactly like role (never silently dropped). Typed UNKNOWN
     *  (R2 at 4ac243c3): the ingress preserves RAW presence — including null and other
     *  invalid shapes — so the ONE canonical RigSpec validator rejects present-invalid
     *  values; the normalizer must never erase presence into absence/floor. */
    permissionPolicy?: unknown;
    /** `remote_control` (Claude Code Remote Control). Typed UNKNOWN for the same reason as
     *  permissionPolicy: the ingress preserves RAW presence so the canonical validator rejects a
     *  non-boolean or a non-claude `true`, rather than the ingress erasing it into absence. */
    remoteControl?: unknown;
    chrome?: unknown;
    /** `ask_in_modal`. Typed UNKNOWN like remoteControl: RAW presence preserved so the canonical validator rejects a bad value. */
    askInModal?: unknown;
    /** `code_mode`. Typed UNKNOWN like remoteControl: RAW presence preserved so the canonical validator rejects a bad value. */
    codeMode?: unknown;
    /** `claude_config_dir`. Typed UNKNOWN: RAW presence preserved so the canonical validator rejects a bad value. */
    claudeConfigDir?: unknown;
    /** `pda` block. Typed UNKNOWN: RAW presence is preserved so the canonical validator owns the shape. */
    pda?: unknown;
    restorePolicy?: unknown;
    label?: string | undefined;
    /** Member `compaction_strategy`. Typed UNKNOWN (RAW presence preserved; the canonical validator owns the vocabulary). */
    compactionStrategy?: unknown;
    /** Member `mechanic` (seat@rig address). Typed UNKNOWN: the canonical validator rejects non-canonical values. */
    mechanic?: unknown;
    /** Member `startup` block. Typed UNKNOWN: the canonical validateStartupBlock owns the shape. */
    startup?: unknown;
    /**
     * OPR.0.4.6.FAC1: optional seat-side role; threaded through
     * buildExpansionSpecObject → the pod-member schema → nodes.role
     * (a provided role is never silently dropped — the sibling-layer
     * rule). Typed UNKNOWN like permissionPolicy: the ingress preserves RAW presence so the
     * canonical validator rejects a present-invalid role as `rig up` does.
     */
    role?: unknown;
    /** Optional session source declaration; threaded through to launch. */
    sessionSource?: SessionSourceSpec | undefined;
    /**
     * Optional reference to a named starter registry entry; threaded
     * through expansion → buildSyntheticSpec → daemon instantiation,
     * matching the pass-through shape of `sessionSource`. Typed UNKNOWN: raw presence is
     * preserved so the canonical validator rejects malformed shapes as `rig up` does.
     */
    starterRef?: unknown;
  }[];
  edges: { from: string; to: string; kind: string }[];
}
