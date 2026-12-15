// workspaces-pocg.9.52 (Hex T2f S9): the rigs, roles, node runtimes and session statuses the workflow resolves owners against, in the
// workflow's words. WorkflowRuntime, the projector, the role-resolution context and the exception-readiness inspection used to run these
// reads on a raw database handle; they now ask this port, and SqliteWorkflowRigDirectory (adapters/sqlite-workflow-rig-directory.ts)
// owns the SQL, moved there unchanged. The port names no connection: the composition edge (adapters/sqlite-workflow-composition.ts)
// builds the directory over the runtime's own connection, so these reads still run inside the runtime's transaction.
import type { NodeId } from "../node-id.js";
import type { RigId } from "../rig-id.js";
import type { RigReferenceResolution } from "../rig-ref.js";

export interface WorkflowRigDirectory {
  /** Every unarchived registered rig name, distinct and ascending. */
  registeredRigNames(): string[];
  /** Resolve a rig reference (id or name) through the canonical rig-ref rule: exact id first, archived refused, unarchived by name, ambiguity refused. */
  resolveRig(ref: string): RigReferenceResolution;
  /** Whether `ref` resolves unambiguously to a live (unarchived) rig through `resolveRig`. */
  isRigRegistered(ref: string): boolean;
  /** Resolve a bound rig reference (id or name) through `resolveRig`, returning the unique live rig's id or null when not found or ambiguous. */
  boundRigId(ref: string): RigId | null;
  /** Structural role coverage: whether any seat of the unique live rig resolved for `rigRef` declares this role, at any lifecycle state. */
  rigDeclaresRole(rigRef: string, role: string): boolean;
  /** The runtime recorded on a node (the harness-pin source), or null when the node or its runtime is absent. */
  nodeRuntime(nodeId: NodeId): string | null;
  /** The recorded status of one session row, or undefined when the row is absent. */
  sessionStatus(sessionId: string): string | undefined;
  /** The unique live rig's explicit workspace root from workspace_json.workspaceRoot, or null when unset or unresolved. */
  rigWorkspaceRoot?(rigRef: string): string | null;
}
