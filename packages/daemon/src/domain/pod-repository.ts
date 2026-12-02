import type { Pod } from "./types.js";
import type { RigId } from "./rig-id.js";

/** A new pod's optional fields. */
export interface PodOptions {
  summary?: string;
  continuityPolicyJson?: string;
}

/**
 * The pods of a rig (bounded context domains within it): the domain's outbound port for pod records (workspaces-yt9v).
 * A pod's createdAt is the text the record holds, as TimeText (workspaces-4p5j).
 */
export interface PodRepository {
  /** Create a pod within a rig and return it as stored. */
  createPod(rigId: RigId, namespace: string, label: string, opts?: PodOptions): Pod;
  /** The pod with this id, or null. */
  getPod(podId: string): Pod | null;
  /** The pod of this rig with this authored namespace, or null. */
  getPodByNamespace(rigId: RigId, namespace: string): Pod | null;
  /** Every pod of this rig, ordered by creation time. */
  getPodsForRig(rigId: RigId): Pod[];
  /** Every pod of this rig, in the order the store recorded them: the order a snapshot keeps (workspaces-4p5j). */
  getPodsForRigInRecordOrder(rigId: RigId): Pod[];
  /** Delete a pod; its nodes keep no pod (ON DELETE SET NULL). */
  deletePod(podId: string): void;
  /** TRANSITIONAL: the same-connection question RigSpecExporter, SnapshotCapture and WhoamiService ask of it (workspaces-yt9v, 4p5j). */
  sharesConnectionWith(handle: unknown): boolean;
}
