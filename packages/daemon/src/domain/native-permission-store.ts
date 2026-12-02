import type { NodeBinding } from "./runtime-adapter.js";
import { permissionBindingOverride, type NativePermissionSelection } from "./native-permission-selection.js";
import { builtinLaunchPosture } from "./permission-policy/policy-ref.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { NativePermissionRecords } from "./native-permission-records.js";
import type { TimeText } from "./time-values.js";

export interface StoredNativePermissionSelection extends NativePermissionSelection {
  actor: string;
  reason: string;
  updatedAt: TimeText;
}

export type PermissionModeSource = "explicit" | "member_spec" | "rig_spec" | "kernel_default" | "system_default";

export interface ResolvedSeatPermission {
  effectiveMode: string;
  source: PermissionModeSource;
  launchPosture?: "floor" | "full_bypass" | "auto";
  permissionMode?: string;
  fallbackReason?: string;
}

/** The stable node owns the desired setting. Native history and current processes are untouched. */
export class NativePermissionStore {
  /** Its records come through the NativePermissionRecords port (workspaces-pocg.15.4); every decision stays here. */
  constructor(private readonly records: NativePermissionRecords) {}

  /** TRANSITIONAL: whether its records run on the given database handle (workspaces-pocg.15.4 N1). */
  sharesConnectionWith(handle: unknown): boolean { return this.records.sharesConnectionWith(handle); }

  /** Kernel is the persisted class-of-one rig, never a pane-name or cwd heuristic.
   * Authored policies and named Codex profiles keep their existing meaning. */
  private launchDefault(nodeId: NodeId, runtime: string): "kernel" | "team" | undefined {
    if (runtime !== "claude-code" && runtime !== "codex") return undefined;
    try {
      const facts = this.records.launchDefaultFactsOf(nodeId);
      if (!facts || facts.memberPolicy != null || facts.rigPolicy != null
        || (runtime === "codex" && facts.codexProfile?.trim())) return undefined;
      return facts.rigName === "kernel" ? "kernel" : "team";
    } catch {
      // This optional default must not block otherwise supported launches when
      // its metadata lookup is unavailable. Keep the existing permission path.
      return undefined;
    }
  }

  /** One decision shared by fresh/continue, legacy restore and same-seat handover. */
  launchOverride(nodeId: NodeId, runtime: string): Pick<NodeBinding, "launchPosture" | "permissionMode" | "kernelAuthority" | "teamPermissionDefault"> {
    const selection = this.read(nodeId);
    if (selection && selection.runtime !== runtime) {
      throw new Error("Seat runtime changed since permission selection; explicitly select again or inherit.");
    }
    const launchDefault = selection ? undefined : this.launchDefault(nodeId, runtime);
    if (launchDefault === "kernel") {
      return { kernelAuthority: true, teamPermissionDefault: false, launchPosture: runtime === "codex" ? "full_bypass" : "floor" };
    }
    return { kernelAuthority: false, teamPermissionDefault: launchDefault === "team", ...permissionBindingOverride(selection) };
  }

  read(nodeId: NodeId): StoredNativePermissionSelection | null {
    const row = this.records.selectionOf(nodeId);
    if (!row) return null;
    if ((row.runtime !== "codex" && row.runtime !== "claude-code") || !/^[A-Za-z][A-Za-z0-9_]*$/.test(row.mode)
      || (row.runtime === "codex" && row.mode !== "floor" && row.mode !== "full_bypass")) {
      throw new Error("Invalid persisted native permission selection; launch refused.");
    }
    return { runtime: row.runtime, mode: row.mode, actor: row.actor, reason: row.reason, updatedAt: row.updatedAt };
  }

  write(nodeId: NodeId, selection: NativePermissionSelection | null, actor: string, reason: string): void {
    if (!selection) {
      this.records.clearSelection(nodeId);
      return;
    }
    this.records.saveSelection(nodeId, selection, actor, reason);
  }

  resolve(nodeId: NodeId, runtime: string): ResolvedSeatPermission {
    // Level 1: Explicit per-seat selection (records actor + reason, overrides member and rig)
    const explicit = this.read(nodeId);
    if (explicit) {
      if (explicit.runtime !== runtime) {
        throw new Error("Seat runtime changed since permission selection; explicitly select again or inherit.");
      }
      return {
        effectiveMode: explicit.mode,
        source: "explicit",
        ...(explicit.mode === "floor" || explicit.mode === "full_bypass"
          ? { launchPosture: explicit.mode }
          : {}),
        ...(explicit.mode !== "floor" && explicit.mode !== "full_bypass"
          ? { permissionMode: explicit.mode }
          : {}),
      };
    }

    // Query node for member-level policy, resolved posture, and rig_id
    let memberPolicy: string | null = null;
    let nodePosture: string | null = null;
    let rigId: RigId | null = null;
    let rigPolicy: string | null = null;
    let rigPosture: string | null = null;

    try {
      const nodeRow = this.records.nodePolicyOf(nodeId);

      if (nodeRow) {
        memberPolicy = nodeRow.permissionPolicy;
        nodePosture = nodeRow.launchPosture;
        rigId = nodeRow.rigId;
      }

      if (rigId) {
        const rigRow = this.records.rigPolicyOf(rigId);

        if (rigRow) {
          rigPolicy = rigRow.permissionPolicy;
          rigPosture = rigRow.launchPosture;
        }
      }
    } catch {
      // Table or column might be missing in minimal/legacy test environments
    }

    // Level 2: Member-level declaration in rig.yaml
    // Precedence: member's own declaration must never be silently outranked by a rig-wide default.
    if (memberPolicy !== null) {
      const effectivePosture = nodePosture ?? builtinLaunchPosture(memberPolicy);

      if (effectivePosture === "auto") {
        if (runtime !== "claude-code") {
          const runtimeName = runtime === "codex" ? "Codex" : runtime === "pi" ? "Pi" : runtime;
          return {
            effectiveMode: "floor",
            source: "member_spec",
            launchPosture: "floor",
            fallbackReason: `${runtimeName} has no auto mode and launches at the floor`,
          };
        }
        return {
          effectiveMode: "auto",
          source: "member_spec",
          launchPosture: "auto",
          permissionMode: "auto",
        };
      }

      if (effectivePosture === "full_bypass") {
        return {
          effectiveMode: "full_bypass",
          source: "member_spec",
          launchPosture: "full_bypass",
        };
      }

      // effectivePosture === "floor" (e.g. builtin:locked, none, or custom floor policy)
      return {
        effectiveMode: runtime === "codex" ? "floor" : "acceptEdits",
        source: "member_spec",
        launchPosture: "floor",
      };
    }

    // Kernel's operational default also replaces persisted no-policy floor provenance.
    if (this.launchDefault(nodeId, runtime) === "kernel") {
      return { effectiveMode: runtime === "codex" ? "full_bypass" : "acceptEdits", source: "kernel_default",
        launchPosture: runtime === "codex" ? "full_bypass" : "floor" };
    }

    // Level 3: Rig-level declaration in rig.yaml
    // Applied when the member did not declare its own policy.
    const effectiveRigPosture = rigPosture ?? (
      rigPolicy !== null ? builtinLaunchPosture(rigPolicy)
      : (nodePosture && nodePosture !== "floor" ? nodePosture : null)
    );

    if (rigPolicy !== null || effectiveRigPosture !== null) {
      const posture = effectiveRigPosture ?? "floor";

      if (posture === "auto") {
        if (runtime !== "claude-code") {
          const runtimeName = runtime === "codex" ? "Codex" : runtime === "pi" ? "Pi" : runtime;
          return {
            effectiveMode: "floor",
            source: "rig_spec",
            launchPosture: "floor",
            fallbackReason: `${runtimeName} has no auto mode and launches at the floor`,
          };
        }
        return {
          effectiveMode: "auto",
          source: "rig_spec",
          launchPosture: "auto",
          permissionMode: "auto",
        };
      }

      if (posture === "full_bypass") {
        return {
          effectiveMode: "full_bypass",
          source: "rig_spec",
          launchPosture: "full_bypass",
        };
      }

      // posture === "floor" (e.g. builtin:locked, none)
      return {
        effectiveMode: runtime === "codex" ? "floor" : "acceptEdits",
        source: "rig_spec",
        launchPosture: "floor",
      };
    }

    // Level 4: System default floor
    return {
      effectiveMode: runtime === "codex" ? "floor" : "acceptEdits",
      source: "system_default",
      launchPosture: "floor",
    };
  }

  apply(binding: NodeBinding, runtime: string): NodeBinding {
    const override = this.launchOverride(binding.nodeId, runtime);
    const effectivePosture = override.launchPosture ?? binding.launchPosture;
    const permissionMode = override.permissionMode ?? (effectivePosture === "auto" && runtime === "claude-code" ? "auto" : undefined);
    return {
      ...binding,
      ...override,
      ...(override.kernelAuthority ? { permissionMode: undefined } : {}),
      ...(permissionMode ? { permissionMode } : {}),
    };
  }
}
