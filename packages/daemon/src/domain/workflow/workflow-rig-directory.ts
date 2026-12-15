// workspaces-pocg.9.52 (Hex T2f S9): the rigs, roles, node runtimes and session statuses the workflow resolves owners against, in the
// workflow's words. WorkflowRuntime, the projector, the role-resolution context and the exception-readiness inspection used to run these
// reads on a raw database handle; they now ask this port, and SqliteWorkflowRigDirectory (adapters/sqlite-workflow-rig-directory.ts)
// owns the SQL, moved there unchanged. The port names no connection: the composition edge (adapters/sqlite-workflow-composition.ts)
// builds the directory over the runtime's own connection, so these reads still run inside the runtime's transaction.
import type { NodeId } from "../node-id.js";
import type { RigId } from "../rig-id.js";

export interface WorkflowRigDirectory {
  /** Every registered rig name, distinct and ascending. */
  registeredRigNames(): string[];
  /** Whether any rig is registered under this exact name. */
  isRigRegistered(name: string): boolean;
  /** The bound rig's fresh name-to-id resolution: the oldest rig registered under this name, or null when none is. */
  boundRigId(name: string): RigId | null;
  /** Structural role coverage: whether any seat of the named rig declares this role, at any lifecycle state. */
  rigDeclaresRole(rigName: string, role: string): boolean;
  /** The runtime recorded on a node (the harness-pin source), or null when the node or its runtime is absent. */
  nodeRuntime(nodeId: NodeId): string | null;
  /** The recorded status of one session row, or undefined when the row is absent. */
  sessionStatus(sessionId: string): string | undefined;
  /** The registered rig's confined workspace root (workspace_json.workspaceRoot, install_root, or single unambiguous node cwd), or null. */
  rigWorkspaceRoot?(rigName: string): string | null;
}
